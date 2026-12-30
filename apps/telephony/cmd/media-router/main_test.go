package main

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	pb "github.com/fatihguzeldev/ayerf/apps/telephony/gen/telephony/v1"
	"github.com/gorilla/websocket"
	"google.golang.org/grpc"
)

type routes struct {
	pb.TelephonyClient
	workers map[string]string
}

func (r routes) Route(_ context.Context, in *pb.RouteRequest, _ ...grpc.CallOption) (*pb.RouteResponse, error) {
	id := in.GetChannelId()
	if id == "" && in.GetReservation().GetEpoch() == 2 {
		id = in.GetReservation().GetCallId()
	}
	if addr := r.workers[id]; addr != "" {
		return &pb.RouteResponse{CallId: id, Epoch: 2, Address: addr}, nil
	}
	return nil, fmt.Errorf("expired")
}
func TestMedia(t *testing.T) {
	workers := make(map[string]string)
	for _, id := range []string{"a", "b"} {
		s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/prefetch" {
				if r.Header.Get("Authorization") != "Bearer secret" {
					t.Error("missing prefetch auth")
				}
				return
			}
			if r.Header.Get("X-Call-ID") != id || r.Header.Get("X-Epoch") != "2" || r.URL.Query().Get("token") != "secret" {
				t.Error("wrong routing headers")
			}
			ws, err := upgrade.Upgrade(w, r, nil)
			if err != nil {
				t.Error(err)
				return
			}
			defer ws.Close()
			for {
				k, b, e := ws.ReadMessage()
				if e != nil {
					return
				}
				if k == websocket.TextMessage && string(b) == "finish" {
					ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""), time.Now().Add(time.Second))
					return
				}
				if e = ws.WriteMessage(k, append([]byte(id), b...)); e != nil {
					return
				}
			}
		}))
		defer s.Close()
		workers[id] = strings.TrimPrefix(s.URL, "http://")
	}
	p := router{client: routes{workers: workers}, token: "secret"}
	mux := http.NewServeMux()
	mux.HandleFunc("/telephony/ws", p.media)
	mux.HandleFunc("/prefetch", p.prefetch)
	s := httptest.NewServer(mux)
	defer s.Close()
	for _, test := range []struct {
		auth, body string
		status     int
	}{
		{"", "", 401}, {"Bearer secret", `{"call_id":"a","epoch":1}`, 404}, {"Bearer secret", `{"call_id":"a","epoch":2}`, 200},
	} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest("POST", "/prefetch", strings.NewReader(test.body))
		req.Header.Set("Authorization", test.auth)
		p.prefetch(rec, req)
		if rec.Code != test.status {
			t.Errorf("prefetch status %d", rec.Code)
		}
	}
	u := "ws" + s.URL[4:] + "/telephony/ws"
	if _, r, e := dial.Dial(u, nil); e == nil || r.StatusCode != 401 {
		t.Fatal("unauthenticated socket")
	}
	clients := make(map[string]*websocket.Conn)
	for _, id := range []string{"expired", "a", "b"} {
		ws, _, e := dial.Dial(u+"?token=secret", nil)
		if e != nil {
			t.Fatal(e)
		}
		defer ws.Close()
		ws.SetReadDeadline(time.Now().Add(3 * time.Second))
		first := fmt.Sprintf(`{"event":"MEDIA_START","channel_id":"%s","format":"ulaw"}`, id)
		ws.WriteMessage(websocket.TextMessage, []byte(first))
		k, b, e := ws.ReadMessage()
		if id == "expired" && e != nil {
			continue
		}
		if e != nil || string(b) != id+first || k != websocket.TextMessage {
			t.Fatalf("lost MEDIA_START: %s %v", b, e)
		}
		clients[id] = ws
	}
	p.draining.Store(true)
	for id, ws := range clients {
		ws.WriteMessage(websocket.BinaryMessage, []byte{0, 255})
		k, b, e := ws.ReadMessage()
		if e != nil || string(b) != id+"\x00\xff" || k != websocket.BinaryMessage {
			t.Errorf("wrong worker %x %v", b, e)
		}
		ws.WriteMessage(websocket.TextMessage, []byte("finish"))
		if _, _, err := ws.ReadMessage(); !websocket.IsCloseError(err, websocket.CloseGoingAway) {
			t.Errorf("expected close frame after worker exit, got %v", err)
		}
	}
	if p.routed.Load() != 2 {
		t.Error("unexpected route count")
	}
}
