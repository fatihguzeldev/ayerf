package main

import (
	"log"
	"net"
	"net/http"
	"time"

	"github.com/fatihguzeldev/ayerf/apps/telephony/internal/ari"
	"github.com/fatihguzeldev/ayerf/apps/telephony/internal/control"
	"github.com/fatihguzeldev/ayerf/apps/telephony/internal/service"
	"github.com/jackc/pgx/v5/pgxpool"
)

func main() {
	ctx, stop := service.Context()
	defer stop()
	config, err := pgxpool.ParseConfig(service.Env("DATABASE_URL", ""))
	if err != nil {
		log.Fatal("invalid DATABASE_URL")
	}
	config.ConnConfig.ConnectTimeout = 3 * time.Second
	db, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		log.Fatal("invalid database configuration")
	}
	env := service.Env
	opts := control.Options{
		Backend: env("SERVER_BASE_URL", "http://backend:3000"), Router: env("PIPECAT_BASE_URL", "http://media-router:7860"),
		Key: env("SVC_VOICE_AGENT_KEY", ""), Token: env("PIPECAT_TOKEN", ""),
		Domain: env("WORKER_DOMAIN", "voice-worker."+env("NAMESPACE", "ayerf")+".svc.cluster.local"),
		Queue:  time.Duration(service.Positive("QUEUE_SECONDS", 60)) * time.Second, MaxSessions: service.Positive("MAX_SESSIONS", 100),
		Initial: ari.Config{URL: env("ARI_URL", "http://asterisk:8088/ari"), User: env("ARI_USER", "ayerf"), Password: env("ARI_PASSWORD", ""), App: env("STASIS_APP", "ayerf"), Connection: env("WS_CONNECTION_ID", "voice")},
	}
	server := control.New(db, opts)
	service.HTTP(":8081", http.NewServeMux(), server.Ready, server.Metrics)
	for db.Ping(ctx) != nil {
		log.Print("waiting for PostgreSQL")
		select {
		case <-ctx.Done():
			return
		case <-time.After(2 * time.Second):
		}
	}
	if err := server.Start(ctx); err != nil {
		log.Fatal(err)
	}
	listener, err := net.Listen("tcp", ":50051")
	if err != nil {
		log.Fatal(err)
	}
	rpc := server.RPC()
	go func() { <-ctx.Done(); rpc.Stop() }()
	if err := rpc.Serve(listener); err != nil {
		log.Fatal(err)
	}
}
