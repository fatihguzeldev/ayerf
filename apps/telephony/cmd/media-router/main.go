package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	pb "github.com/fatihguzeldev/ayerf/apps/telephony/gen/telephony/v1"
	"github.com/fatihguzeldev/ayerf/apps/telephony/internal/service"
	"github.com/gorilla/websocket"
)

type router struct {
	client                 pb.TelephonyClient
	token                  string
	draining               atomic.Bool
	active, routed, micros atomic.Int64
	sessions               sync.WaitGroup
}

func (p *router) prefetch(w http.ResponseWriter, r *http.Request) {
	if !service.Matches(r.Header.Get("Authorization"), "Bearer "+p.token) {
		w.WriteHeader(401)
		return
	}
	if p.draining.Load() {
		w.WriteHeader(503)
		return
	}
	var res pb.Reservation
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 4096))
	if err != nil || json.Unmarshal(data, &res) != nil || res.CallId == "" || res.Epoch == 0 {
		w.WriteHeader(400)
		return
	}
	route, err := p.client.Route(r.Context(), &pb.RouteRequest{Match: &pb.RouteRequest_Reservation{Reservation: &res}})
	if err != nil {
		w.WriteHeader(404)
		return
	}
	body, _ := json.Marshal(&res)
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "POST", "http://"+route.Address+"/prefetch", bytes.NewReader(body))
	if err != nil {
		w.WriteHeader(502)
		return
	}
	req.Header.Set("Authorization", "Bearer "+p.token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := noRedirect.Do(req)
	if err != nil {
		w.WriteHeader(502)
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		w.WriteHeader(502)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	io.WriteString(w, `{"ok":true}`)
}

var noRedirect = http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
var upgrade = websocket.Upgrader{Subprotocols: []string{"media"}, HandshakeTimeout: 5 * time.Second}
var dial = websocket.Dialer{Subprotocols: []string{"media"}, HandshakeTimeout: 5 * time.Second}

func (p *router) media(w http.ResponseWriter, r *http.Request) {
	if !service.Matches(r.URL.Query().Get("token"), p.token) {
		w.WriteHeader(401)
		return
	}
	p.sessions.Add(1)
	defer p.sessions.Done()
	if p.draining.Load() {
		w.WriteHeader(503)
		return
	}
	src, err := upgrade.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer src.Close()
	src.SetReadLimit(65536)
	src.SetReadDeadline(time.Now().Add(5 * time.Second))
	kind, first, err := src.ReadMessage()
	start := time.Now()
	var hello struct {
		Event     string
		ChannelID string `json:"channel_id"`
		Format    string
	}
	if err != nil || kind != websocket.TextMessage || json.Unmarshal(first, &hello) != nil || hello.Event != "MEDIA_START" || hello.ChannelID == "" || hello.Format != "ulaw" {
		return
	}
	route, err := p.client.Route(r.Context(), &pb.RouteRequest{Match: &pb.RouteRequest_ChannelId{ChannelId: hello.ChannelID}})
	if err != nil {
		return
	}
	headers := http.Header{}
	headers.Set("X-Call-ID", route.CallId)
	headers.Set("X-Epoch", strconv.Itoa(int(route.Epoch)))
	dst, _, err := dial.DialContext(r.Context(), "ws://"+route.Address+"/telephony/ws?token="+url.QueryEscape(p.token), headers)
	if err != nil {
		return
	}
	defer dst.Close()
	dst.SetReadLimit(65536)
	dst.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if dst.WriteMessage(kind, first) != nil {
		return
	}
	src.SetReadDeadline(time.Time{})
	p.active.Add(1)
	defer p.active.Add(-1)
	p.routed.Add(1)
	p.micros.Add(time.Since(start).Microseconds())
	done := make(chan struct{}, 2)
	pipe := func(in, out *websocket.Conn) {
		defer func() { done <- struct{}{} }()
		for {
			kind, b, err := in.ReadMessage()
			if err != nil {
				return
			}
			out.SetWriteDeadline(time.Now().Add(5 * time.Second))
			if out.WriteMessage(kind, b) != nil {
				return
			}
		}
	}
	go pipe(src, dst)
	go pipe(dst, src)
	<-done
	// The peers have separate WebSocket handshakes. Notify the surviving
	// endpoint before interrupting its reader so it sees a close, not EOF.
	deadline := time.Now().Add(500 * time.Millisecond)
	for _, peer := range []*websocket.Conn{src, dst} {
		peer.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseGoingAway, ""), deadline)
		peer.Close()
	}
	<-done
}

func (p *router) metrics(w http.ResponseWriter, r *http.Request) {
	fmt.Fprintf(w, "ayerf_media_active %d\nayerf_media_route_seconds_count %d\nayerf_media_route_seconds_sum %f\n", p.active.Load(), p.routed.Load(), float64(p.micros.Load())/1e6)
}

func main() {
	ctx, stop := service.Context()
	defer stop()
	client, closeConn := service.Telephony()
	defer closeConn()
	if service.Env("TELEPHONY_WS_AUTH", "required") != "required" {
		log.Fatal("TELEPHONY_WS_AUTH must be required")
	}
	p := router{client: client, token: service.Env("PIPECAT_TOKEN", "")}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /telephony/ws", p.media)
	mux.HandleFunc("POST /prefetch", p.prefetch)
	srv := service.HTTP(":7860", mux, func() bool { return !p.draining.Load() }, p.metrics)
	<-ctx.Done()
	p.draining.Store(true)
	// Hijacked sockets outlive HTTP shutdown. Wait for established calls too.
	srv.Shutdown(context.Background())
	p.sessions.Wait()
}
