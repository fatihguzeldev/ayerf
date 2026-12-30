package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	pb "github.com/fatihguzeldev/ayerf/apps/telephony/gen/telephony/v1"
	"google.golang.org/grpc"
)

type phone struct {
	pb.TelephonyClient
	st    *pb.GetStatusResponse
	drain *pb.DrainRequest
	empty bool
}

func (p *phone) GetStatus(context.Context, *pb.GetStatusRequest, ...grpc.CallOption) (*pb.GetStatusResponse, error) {
	return p.st, nil
}
func (p *phone) Drain(ctx context.Context, r *pb.DrainRequest, _ ...grpc.CallOption) (*pb.DrainResponse, error) {
	p.drain = r
	p.st.Workers[1].Draining = r.Draining
	return &pb.DrainResponse{Empty: p.empty}, nil
}

func TestScale(t *testing.T) {
	p := &phone{st: &pb.GetStatusResponse{Connected: true, Workers: []*pb.Worker{
		{WorkerId: "voice-worker-0", Ready: true}, {WorkerId: "voice-worker-1", Ready: true},
	}}}
	updates := make(chan int, 8)
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer token" {
			t.Error("missing auth")
		}
		var resource scale
		resource.Metadata.Name = "voice-worker"
		resource.Metadata.Version = "123"
		resource.Spec.Replicas = 2
		resource.Status.Replicas = 2
		if r.Method == "PUT" {
			if err := json.NewDecoder(r.Body).Decode(&resource); err != nil || resource.Metadata.Version != "123" {
				t.Error("missing precondition")
			}
			updates <- resource.Spec.Replicas
		}
		json.NewEncoder(w).Encode(resource)
	}))
	defer api.Close()
	c := controller{phone: p, api: api.Client(), url: api.URL, tokenPath: t.TempDir() + "/token", floor: 1, ceiling: 10, perWorker: 2, maxSessions: 8}
	if err := os.WriteFile(c.tokenPath, []byte("token"), 0600); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	step := func() {
		if err := c.reconcile(t.Context(), now); err != nil {
			t.Fatal(err)
		}
		now = now.Add(31 * time.Second)
	}
	p.st.Reserved = 1
	step()
	step()
	if p.drain == nil || !p.drain.Draining || p.drain.WorkerId != "voice-worker-1" || len(updates) != 0 {
		t.Fatal("reservation lost")
	}
	p.st.Queued = 1
	p.st.Callbacks = 1
	step()
	if p.drain.Draining || len(updates) != 0 {
		t.Fatal("ignored returning demand")
	}
	p.st.Callbacks = 10
	step()
	if len(updates) != 1 || <-updates != 4 {
		t.Fatal("inference cap ignored")
	}
	p.st.Callbacks = 0
	p.st.Queued = 0
	p.st.Reserved = 0
	p.empty = true
	p.st.Workers[1].Ready = false
	step()
	step()
	if len(updates) != 0 {
		t.Fatal("incomplete telemetry triggered shrink")
	}
	p.st.Workers[1].Ready = true
	step()
	step()
	if len(updates) != 1 || <-updates != 1 {
		t.Fatal("did not shrink after drain acknowledgement")
	}
}
