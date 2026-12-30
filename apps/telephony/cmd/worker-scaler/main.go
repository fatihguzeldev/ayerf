package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"strings"
	"sync/atomic"
	"time"

	pb "github.com/fatihguzeldev/ayerf/apps/telephony/gen/telephony/v1"
	"github.com/fatihguzeldev/ayerf/apps/telephony/internal/service"
)

type scale struct {
	Kind       string `json:"kind"`
	APIVersion string `json:"apiVersion"`
	Metadata   struct {
		Name      string `json:"name"`
		Namespace string `json:"namespace"`
		Version   string `json:"resourceVersion"`
	} `json:"metadata"`
	Spec struct {
		Replicas int `json:"replicas"`
	} `json:"spec"`
	Status struct {
		Replicas int `json:"replicas"`
	} `json:"status"`
}
type controller struct {
	phone                                  pb.TelephonyClient
	api                                    *http.Client
	url, tokenPath                         string
	floor, ceiling, perWorker, maxSessions int
	idleSince                              time.Time
	replicas                               atomic.Int64
	healthy                                atomic.Bool
}

func (c *controller) request(ctx context.Context, method string, resource *scale) error {
	token, err := os.ReadFile(c.tokenPath)
	if err != nil {
		return err
	}
	var payload []byte
	if method == "PUT" {
		payload, err = json.Marshal(resource)
		if err != nil {
			return err
		}
	}
	r, err := http.NewRequestWithContext(ctx, method, c.url, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	r.Header.Set("Authorization", "Bearer "+strings.TrimSpace(string(token)))
	r.Header.Set("Content-Type", "application/json")
	resp, err := c.api.Do(r)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("Kubernetes scale HTTP %d", resp.StatusCode)
	}
	if err = json.NewDecoder(resp.Body).Decode(resource); err != nil {
		return err
	}
	if resource.Metadata.Name != "voice-worker" || resource.Metadata.Version == "" {
		return errors.New("invalid scale response")
	}
	c.replicas.Store(int64(resource.Spec.Replicas))
	return nil
}

func (c *controller) desired(st *pb.GetStatusResponse) int {
	demand := int(st.Active) + int(st.Reserved) + int(st.Queued) + int(st.Callbacks)
	return max(c.floor, min(c.ceiling, (min(demand, c.maxSessions)+c.perWorker-1)/c.perWorker))
}

func (c *controller) reconcile(ctx context.Context, now time.Time) error {
	var resource scale
	if err := c.request(ctx, "GET", &resource); err != nil {
		return err
	}
	n := resource.Spec.Replicas
	st, err := c.phone.GetStatus(ctx, &pb.GetStatusRequest{})
	if err != nil {
		return err
	}
	if !st.Connected {
		return errors.New("waiting for ARI")
	}
	desired := c.desired(st)
	top := fmt.Sprintf("voice-worker-%d", n-1)
	available := 0
	for _, worker := range st.Workers {
		if worker.Ready {
			available++
		}
		// A previous shrink may have been cancelled or this ordinal may have been recreated.
		if worker.Draining && (desired >= n || worker.WorkerId != top) {
			inRange := false
			for i := 0; i < n; i++ {
				if worker.WorkerId == fmt.Sprintf("voice-worker-%d", i) {
					inRange = true
					break
				}
			}
			if inRange {
				_, err := c.phone.Drain(ctx, &pb.DrainRequest{WorkerId: worker.WorkerId})
				if err != nil {
					return err
				}
			}
		}
	}
	if desired >= n {
		c.idleSince = time.Time{}
		if desired == n {
			return nil
		}
		resource.Spec.Replicas = desired
	} else {
		if resource.Status.Replicas != n || available != n || len(st.Workers) != n || st.Queued+st.Callbacks > 0 {
			c.idleSince = time.Time{}
			return nil
		}
		if c.idleSince.IsZero() {
			c.idleSince = now
		}
		if now.Sub(c.idleSince) < 30*time.Second {
			return nil
		}
		drain, err := c.phone.Drain(ctx, &pb.DrainRequest{WorkerId: top, Draining: true})
		if err != nil {
			return err
		}
		if !drain.Empty {
			return nil
		}
		// Worker admission is fenced. Recheck demand and use resourceVersion for the final write.
		latest, err := c.phone.GetStatus(ctx, &pb.GetStatusRequest{})
		if err != nil {
			return err
		}
		if !latest.Connected || c.desired(latest) >= n || latest.Queued+latest.Callbacks > 0 {
			c.idleSince = time.Time{}
			_, err = c.phone.Drain(ctx, &pb.DrainRequest{WorkerId: top})
			return err
		}
		resource.Spec.Replicas = n - 1
	}
	if err := c.request(ctx, "PUT", &resource); err != nil {
		return err
	}
	log.Printf("voice-worker replicas=%d", resource.Spec.Replicas)
	return nil
}

func main() {
	ctx, stop := service.Context()
	defer stop()
	const mount = "/var/run/secrets/kubernetes.io/serviceaccount/"
	ca, err := os.ReadFile(mount + "ca.crt")
	roots := x509.NewCertPool()
	if err != nil || !roots.AppendCertsFromPEM(ca) {
		log.Fatal("missing Kubernetes API certificate")
	}
	phone, closeConn := service.Telephony()
	defer closeConn()
	c := controller{
		phone: phone, url: "https://kubernetes.default.svc/apis/apps/v1/namespaces/" + service.Env("NAMESPACE", "ayerf") + "/statefulsets/voice-worker/scale",
		tokenPath: mount + "token", api: &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}}},
		floor: service.Positive("MIN_WORKERS", 2), ceiling: service.Positive("MAX_WORKERS", 10),
		perWorker: service.Positive("WORKER_CAPACITY", 5), maxSessions: service.Positive("MAX_SESSIONS", 100),
	}
	if c.floor > c.ceiling {
		log.Fatal("MIN_WORKERS exceeds MAX_WORKERS")
	}
	service.HTTP(":8081", http.NewServeMux(), c.healthy.Load, func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "ayerf_worker_replicas %d\n", c.replicas.Load())
	})
	ticker := time.NewTicker(3 * time.Second)
	defer ticker.Stop()
	for {
		err := c.reconcile(ctx, time.Now())
		c.healthy.Store(err == nil)
		if err != nil {
			log.Printf("scaling deferred: %v", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
