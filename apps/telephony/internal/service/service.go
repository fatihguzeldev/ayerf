package service

import (
	"context"
	"crypto/subtle"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	pb "github.com/fatihguzeldev/ayerf/apps/telephony/gen/telephony/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/backoff"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
)

func Env(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	if fallback == "" {
		log.Fatalf("missing %s", key)
	}
	return fallback
}

func Positive(key string, fallback int) int {
	n, err := strconv.Atoi(Env(key, strconv.Itoa(fallback)))
	if err != nil || n <= 0 {
		log.Fatalf("invalid %s", key)
	}
	return n
}

func Matches(got, want string) bool {
	return want != "" && subtle.ConstantTimeCompare([]byte(got), []byte(want)) == 1
}

func Context() (context.Context, context.CancelFunc) {
	return signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
}

func Telephony() (pb.TelephonyClient, func()) {
	auth := "Bearer " + Env("SVC_VOICE_AGENT_KEY", "")
	retry := backoff.DefaultConfig
	retry.MaxDelay = 3 * time.Second
	conn, err := grpc.NewClient(Env("TELEPHONY_ADDR", "telephony:50051"), grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithConnectParams(grpc.ConnectParams{Backoff: retry, MinConnectTimeout: 2 * time.Second}),
		grpc.WithUnaryInterceptor(func(ctx context.Context, method string, req, reply any, cc *grpc.ClientConn, invoke grpc.UnaryInvoker, opts ...grpc.CallOption) error {
			ctx, cancel := context.WithTimeout(metadata.AppendToOutgoingContext(ctx, "authorization", auth), 3*time.Second)
			defer cancel()
			return invoke(ctx, method, req, reply, cc, opts...)
		}))
	if err != nil {
		log.Fatal(err)
	}
	return pb.NewTelephonyClient(conn), func() { conn.Close() }
}

func HTTP(addr string, mux *http.ServeMux, ready func() bool, metrics http.HandlerFunc) *http.Server {
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusOK) })
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		if !ready() {
			w.WriteHeader(http.StatusServiceUnavailable)
		}
	})
	mux.HandleFunc("GET /metrics", metrics)
	srv := &http.Server{Addr: addr, Handler: mux, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, IdleTimeout: 30 * time.Second}
	go func() {
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatal(err)
		}
	}()
	return srv
}
