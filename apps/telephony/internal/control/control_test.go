package control

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	pb "github.com/fatihguzeldev/ayerf/apps/telephony/gen/telephony/v1"
	voice "github.com/fatihguzeldev/ayerf/apps/telephony/gen/voice/v1"
	"github.com/fatihguzeldev/ayerf/apps/telephony/internal/ari"
	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/test/bufconn"
)

type exchange struct {
	t         *testing.T
	mu        sync.Mutex
	workspace string
	events    chan ari.Event
	legs      map[string]bool
	members   map[string][]string
	dials     []string
	tracks    []string
	uploaded  []string
	failNext  bool
}

func (x *exchange) http(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Path
	if strings.HasPrefix(p, "/ari/") {
		if u, pass, _ := r.BasicAuth(); u != "test" || pass != "secret" {
			x.t.Error("missing ARI auth")
		}
	} else if p == "/prefetch" {
		if r.Header.Get("Authorization") != "Bearer media" {
			x.t.Error("wrong prefetch credential")
		}
	} else if r.Header.Get("Authorization") != "Bearer service" {
		x.t.Error("missing backend auth")
	}
	if p == "/ari/events" {
		up := websocket.Upgrader{Subprotocols: []string{"ari"}}
		ws, err := up.Upgrade(w, r, nil)
		if err != nil {
			x.t.Error(err)
			return
		}
		defer ws.Close()
		done := make(chan struct{})
		go func() {
			defer close(done)
			for {
				if _, _, err := ws.ReadMessage(); err != nil {
					return
				}
			}
		}()
		for {
			select {
			case <-done:
				return
			case e := <-x.events:
				if e.Type == "disconnect" || ws.WriteJSON(e) != nil {
					return
				}
			}
		}
	}
	x.mu.Lock()
	defer x.mu.Unlock()
	write := func(a any) { json.NewEncoder(w).Encode(a) }
	switch p {
	case "/internal/server":
		w.WriteHeader(404)
	case "/internal/calls":
		if x.failNext {
			x.failNext = false
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		write(map[string]string{"workspace_id": x.workspace})
	case "/ari/channels":
		var channels []ari.Channel
		for id := range x.legs {
			channels = append(channels, ari.Channel{ID: id, State: "Up"})
		}
		write(channels)
	case "/ari/bridges":
		var bridges []ari.Bridge
		for id, members := range x.members {
			bridges = append(bridges, ari.Bridge{ID: id, Channels: members})
		}
		write(bridges)
	default:
		parts := strings.Split(strings.TrimPrefix(p, "/ari/"), "/")
		switch {
		case strings.HasPrefix(p, "/ari/bridges/"):
			id := parts[1]
			channel := r.URL.Query().Get("channel")
			if len(parts) == 2 {
				switch r.Method {
				case "GET":
					write(ari.Bridge{ID: id, Channels: x.members[id]})
				case "POST":
					x.members[id] = nil
				case "DELETE":
					delete(x.members, id)
				}
			} else if parts[2] == "addChannel" {
				x.members[id] = append(x.members[id], channel)
			} else {
				x.members[id] = slices.DeleteFunc(x.members[id], func(item string) bool { return item == channel })
			}
		case strings.HasPrefix(p, "/ari/channels/"):
			id := parts[1]
			if len(parts) == 2 {
				if r.Method == "DELETE" {
					delete(x.legs, id)
					return
				}
				endpoint := r.URL.Query().Get("endpoint")
				x.dials = append(x.dials, endpoint)
				x.legs[id] = true
				if strings.HasPrefix(endpoint, "WebSocket/") {
					if endpoint != "WebSocket/voice/c(ulaw)f(json)" {
						x.t.Errorf("bad endpoint %s", endpoint)
					}
					x.events <- ari.Event{Type: "StasisStart", Channel: ari.Channel{ID: id}}
				}
			} else if parts[2] == "snoop" {
				x.tracks = append(x.tracks, r.URL.Query().Get("spy"))
			} else if parts[2] == "play" {
				var ev ari.Event
				ev.Type = "PlaybackFinished"
				ev.Playback.ID = parts[3]
				x.events <- ev
			}
		case strings.HasSuffix(p, "/file"):
			w.Write([]byte("recorded data"))
		case r.Method == "PUT" && strings.Contains(p, "/recordings/"):
			data, _ := io.ReadAll(r.Body)
			if string(data) != "recorded data" || r.Header.Get("Content-Type") != "audio/wav" {
				x.t.Error("bad upload")
			}
			x.uploaded = append(x.uploaded, p)
		}
	}
}

func waitFor(t *testing.T, condition func() bool) {
	t.Helper()
	limit := time.Now().Add(6 * time.Second)
	for !condition() {
		if time.Now().After(limit) {
			t.Fatal("timed out")
		}
		time.Sleep(20 * time.Millisecond)
	}
}

type fixture struct {
	*Server
	x       *exchange
	ctx     context.Context
	phone   pb.TelephonyClient
	workers voice.VoiceClient
}

func integration(t *testing.T) *fixture {
	t.Helper()
	url := os.Getenv("TELEPHONY_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("set TELEPHONY_TEST_DATABASE_URL to a dedicated database ending in _test")
	}
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil || !strings.HasSuffix(cfg.ConnConfig.Database, "_test") {
		t.Fatal("test database name must end in _test")
	}
	ctx, cancel := context.WithCancel(context.Background())
	db, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec(ctx, schema+"; TRUNCATE telephony.events,telephony.recordings,telephony.calls,telephony.workers;"); err != nil {
		t.Fatal(err)
	}
	x := &exchange{t: t, workspace: uuid.NewString(), events: make(chan ari.Event, 100), legs: map[string]bool{}, members: map[string][]string{}}
	httpServer := httptest.NewServer(http.HandlerFunc(x.http))
	s := New(db, Options{Backend: httpServer.URL, Router: httpServer.URL, Token: "media", Key: "service", Domain: "localhost",
		Initial:     ari.Config{URL: httpServer.URL + "/ari", User: "test", Password: "secret", App: "ayerf", Connection: "voice"},
		MaxSessions: 2, Queue: time.Second})
	if err = s.Start(ctx); err != nil {
		t.Fatal(err)
	}
	waitFor(t, s.Ready)
	l := bufconn.Listen(1 << 20)
	server := s.RPC()
	go server.Serve(l)
	conn, err := grpc.NewClient("passthrough:///server", grpc.WithTransportCredentials(insecure.NewCredentials()), grpc.WithContextDialer(func(context.Context, string) (net.Conn, error) { return l.Dial() }))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cancel()
		server.Stop()
		conn.Close()
		httpServer.Close()
		db.Close()
	})
	phone := pb.NewTelephonyClient(conn)
	if _, err = phone.GetStatus(ctx, &pb.GetStatusRequest{}); err == nil {
		t.Fatal("anonymous gRPC request accepted")
	}
	auth := metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer service")
	return &fixture{s, x, auth, phone, voice.NewVoiceClient(conn)}
}

type stream = grpc.BidiStreamingClient[voice.WorkerEvent, voice.Command]

func (f *fixture) worker(t *testing.T, n int) stream {
	ctx, cancel := context.WithTimeout(f.ctx, 25*time.Second)
	t.Cleanup(cancel)
	st, err := f.workers.Connect(ctx)
	if err != nil {
		t.Fatal(err)
	}
	id := fmt.Sprintf("voice-worker-%d", n)
	st.Send(&voice.WorkerEvent{Event: &voice.WorkerEvent_Hello{Hello: &voice.Hello{WorkerId: id, Address: "127.0.0.1:7861", Capacity: 1}}})
	if _, err = st.Recv(); err != nil {
		t.Fatal(err)
	}
	st.Send(&voice.WorkerEvent{Event: &voice.WorkerEvent_Heartbeat{Heartbeat: &voice.Heartbeat{Ready: true}}})
	waitFor(t, func() bool {
		status, err := f.phone.GetStatus(ctx, &pb.GetStatusRequest{})
		return err == nil && slices.ContainsFunc(status.Workers, func(w *pb.Worker) bool { return w.WorkerId == id && w.Ready })
	})
	return st
}
func ready(t *testing.T, st stream) *voice.Reserve {
	t.Helper()
	cmd, err := st.Recv()
	if err != nil || cmd.GetReserve() == nil {
		t.Fatalf("missing reservation %v %v", cmd, err)
	}
	r := cmd.GetReserve()
	st.Send(&voice.WorkerEvent{Event: &voice.WorkerEvent_Ready{Ready: &voice.Assignment{CallId: r.CallId, Epoch: r.Epoch}}})
	return r
}
func (f *fixture) attach(t *testing.T, st stream, r *voice.Reserve) {
	t.Helper()
	route := &pb.RouteRequest{Match: &pb.RouteRequest_ChannelId{ChannelId: r.ChannelId}}
	if got, err := f.phone.Route(f.ctx, route); err != nil || got.CallId != r.CallId {
		t.Fatalf("route failed: %v %v", got, err)
	}
	if _, err := f.phone.Route(f.ctx, route); err == nil {
		t.Fatal("duplicate route accepted")
	}
	st.Send(&voice.WorkerEvent{Event: &voice.WorkerEvent_Attached{Attached: &voice.Assignment{CallId: r.CallId, Epoch: r.Epoch}}})
	cmd, err := st.Recv()
	if err != nil || cmd.GetStart().GetCallId() != r.CallId {
		t.Fatalf("wrong start %v %v", cmd, err)
	}
}
func (f *fixture) inbound(id string) {
	f.x.mu.Lock()
	f.x.legs[id] = true
	f.x.mu.Unlock()
	f.x.events <- ari.Event{Type: "StasisStart", Args: []string{"trunk", "101", "1001"}, Channel: ari.Channel{ID: id}}
}
func (f *fixture) status(id, status string) bool {
	c, ok := f.lookup(id)
	return ok && c.Status == status
}
func TestOutboundAndTransfer(t *testing.T) {
	f := integration(t)
	st := f.worker(t, 0)
	req := &pb.DialRequest{CallId: uuid.NewString(), WorkspaceId: f.x.workspace, Number: "101", Target: "1001"}
	var wg sync.WaitGroup
	for range 5 {
		wg.Go(func() {
			if _, err := f.phone.Dial(f.ctx, req); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	r := ready(t, st)
	waitFor(t, func() bool { return f.status(req.CallId, "ringing") })
	f.x.mu.Lock()
	if len(f.x.dials) != 1 || f.x.dials[0] != "PJSIP/1001" {
		t.Errorf("premature media or duplicate calls: %v", f.x.dials)
	}
	f.x.mu.Unlock()
	f.x.events <- ari.Event{Type: "StasisStart", Channel: ari.Channel{ID: "out-" + req.CallId}}
	f.attach(t, st, r)
	xfer := &pb.TransferRequest{CallId: r.CallId, Epoch: r.Epoch, WorkspaceId: f.x.workspace, Target: "1002", OperationId: "first"}
	transfer := func(expected string, cause int) {
		done := make(chan struct{})
		go func() {
			defer close(done)
			got, err := f.phone.Transfer(f.ctx, xfer)
			if err != nil || got.Status != expected {
				t.Errorf("transfer %v %v", got, err)
			}
		}()
		waitFor(t, func() bool { return f.status(r.CallId, "transferring") })
		state, _ := f.lookup(r.CallId)
		kind := "ChannelDestroyed"
		if cause == 0 {
			kind = "StasisStart"
		}
		if cause == 21 {
			f.x.events <- ari.Event{Type: "Dial", DialStatus: "NOANSWER", Peer: ari.Channel{ID: state.Human}}
		}
		f.x.events <- ari.Event{Type: kind, Channel: ari.Channel{ID: state.Human}, Cause: cause}
		<-done
	}
	transfer("busy", 17)
	waitFor(t, func() bool { return f.status(r.CallId, "transfer_failed") })
	xfer.OperationId = "second"
	transfer("rejected", 21)
	xfer.OperationId = "third"
	transfer("timeout", 19)
	xfer.OperationId = "last"
	transfer("transferred", 0)
	waitFor(t, func() bool { return f.status(r.CallId, "transferred") })
	if _, err := f.phone.Transfer(f.ctx, xfer); err != nil {
		t.Fatal(err)
	}
	f.x.events <- ari.Event{Type: "StasisEnd", Channel: ari.Channel{ID: "out-" + r.CallId}}
	waitFor(t, func() bool { return f.status(r.CallId, "completed") })
	waitFor(t, func() bool { f.x.mu.Lock(); defer f.x.mu.Unlock(); return len(f.x.uploaded) == 2 })
	f.x.mu.Lock()
	defer f.x.mu.Unlock()
	if len(f.x.dials) != 6 || !slices.Equal(f.x.tracks, []string{"in", "out"}) || len(f.x.members) != 0 {
		t.Fatalf("unexpected resources: %v %v %v", f.x.dials, f.x.tracks, f.x.members)
	}
}

func TestRecoveryWaitsForAnnouncementBeforeContactingRouter(t *testing.T) {
	// A worker can acknowledge its assignment while the failed router
	// is still in service discovery. No prefetch or media dial is safe yet.
	c := &call{snapshot: snapshot{Status: "reserved", Recovery: true, Playback: "notice"}, s: &Server{}}
	c.ready()
	if !c.prepared {
		t.Fatal("lost the replacement worker's acknowledgement")
	}
	c.handle("earlier", ari.Event{Type: "PlaybackFinished"})
	if c.Playback != "notice" {
		t.Fatal("unrelated playback ended the announcement")
	}
}

func TestRecoveryAndDrain(t *testing.T) {
	f := integration(t)
	primary := f.worker(t, 0)
	backup := f.worker(t, 1)
	f.inbound("caller")
	first := ready(t, primary)
	f.attach(t, primary, first)

	// Reconciliation must preserve a healthy bridge when just the ARI socket dropped.
	f.x.events <- ari.Event{Type: "disconnect"}
	waitFor(t, func() bool { return !f.Ready() })
	waitFor(t, f.Ready)
	checkAssignment := func(r *voice.Reserve, want, allowFinal bool) {
		got, err := f.phone.Validate(f.ctx, &pb.ValidateRequest{CallId: r.CallId, WorkerId: r.WorkerId, Epoch: r.Epoch, AllowFinal: allowFinal})
		if err != nil || got.Valid != want {
			t.Fatalf("validate %v %v", got, err)
		}
	}
	checkAssignment(first, true, false)
	primary.CloseSend()
	second := ready(t, backup)
	if second.CallId != first.CallId || second.Epoch != 2 || second.ChannelId == first.ChannelId || !second.Recovery {
		t.Fatal("wrong replacement")
	}
	checkAssignment(first, false, true)
	checkAssignment(second, true, false)
	req := &pb.DrainRequest{WorkerId: second.WorkerId, Draining: true}
	if result, err := f.phone.Drain(f.ctx, req); err != nil || result.Empty {
		t.Fatal("drained reservation early")
	}
	if command, err := backup.Recv(); err != nil || !command.GetDrain() {
		t.Fatal("missing drain command")
	}
	f.attach(t, backup, second)
	f.x.events <- ari.Event{Type: "StasisEnd", Channel: ari.Channel{ID: first.ChannelId}}
	f.x.events <- ari.Event{Type: "StasisEnd", Channel: ari.Channel{ID: "caller"}}
	waitFor(t, func() bool { return f.status(second.CallId, "completed") })
	checkAssignment(first, false, true)
	checkAssignment(second, true, true)
	checkAssignment(second, false, false)
	backup.Send(&voice.WorkerEvent{Event: &voice.WorkerEvent_Heartbeat{Heartbeat: &voice.Heartbeat{Draining: true}}})
	waitFor(t, func() bool { result, err := f.phone.Drain(f.ctx, req); return err == nil && result.Empty })
	f.x.mu.Lock()
	defer f.x.mu.Unlock()
	if len(f.x.dials) != 2 || len(f.x.tracks) != 2 {
		t.Errorf("unexpected redial or recording reset %v %v", f.x.dials, f.x.tracks)
	}
}

func TestRestartDuringMediaDetach(t *testing.T) {
	f := integration(t)
	c := &call{s: f.Server, a: f.ari.Load(), snapshot: snapshot{
		ID: uuid.NewString(), Workspace: f.x.workspace, Direction: "inbound", Number: "101", Target: "1001",
		Phone: "caller", Bridge: "bridge", Media: "old", Worker: "voice-worker-0", Epoch: 1,
		Status: "connected", Connected: true, Answered: true,
	}}
	f.insert(&c.snapshot)
	c.release()
	saved, _ := f.lookup(c.ID)
	if saved.Worker != "" || saved.Waiting || saved.Media != "" {
		t.Fatal("release must revoke the assignment before requeueing")
	}
	// Recreate the ARI state if the controller stopped just after that commit.
	f.x.mu.Lock()
	f.x.legs["caller"], f.x.legs["old"] = true, true
	f.x.members["bridge"] = []string{"caller", "old"}
	f.x.mu.Unlock()
	f.spawn(saved)
	if !f.reconcile(f.ari.Load()) {
		t.Fatal("missing ARI snapshot")
	}
	waitFor(t, func() bool { return f.status(c.ID, "recovering") })
	restored, _ := f.lookup(c.ID)
	if !restored.Waiting || !restored.Recovery || restored.Deadline.IsZero() || restored.Previous != "voice-worker-0" || restored.LostMedia != "" {
		t.Fatal("lost the bounded recovery or the previous assignment")
	}
	f.x.mu.Lock()
	defer f.x.mu.Unlock()
	if f.x.legs["old"] || !slices.Equal(f.x.members["bridge"], []string{"caller"}) {
		t.Fatal("recovery admitted before the old leg left the bridge")
	}
}

func TestCallbackRegistrationRetry(t *testing.T) {
	f := integration(t)
	parent := snapshot{ID: uuid.NewString()}
	f.insert(&parent)
	s := New(f.db, f.Options)
	s.ctx = f.ctx
	c := &call{s: s, snapshot: snapshot{
		ID: uuid.NewString(), Parent: parent.ID, Ticket: parent.Ticket, Workspace: f.x.workspace,
		Direction: "outbound", Number: "101", Target: "1001",
	}}
	f.insert(&c.snapshot)
	f.x.mu.Lock()
	f.x.failNext = true
	f.x.mu.Unlock()
	c.register()
	if c.Deadline.IsZero() || c.Waiting {
		t.Fatal("failed registration must schedule a retry before joining the queue")
	}
	c.timeout()
	saved, _ := f.lookup(c.ID)
	if !saved.Waiting || !saved.Deadline.IsZero() || saved.Ticket != parent.Ticket {
		t.Fatal("registration retry must leave the callback waiting without a deadline")
	}
}

func TestCallbackAndFIFO(t *testing.T) {
	f := integration(t)
	f.inbound("first")
	var first snapshot
	waitFor(t, func() bool {
		calls := f.pending()
		if len(calls) == 1 && calls[0].Status == "callback_offered" {
			first = calls[0]
			return true
		}
		return false
	})
	f.inbound("second")
	for range 2 {
		f.x.events <- ari.Event{Type: "ChannelDtmfReceived", Channel: ari.Channel{ID: "first"}, Digit: "1"}
	}
	waitFor(t, func() bool { return f.status(first.ID, "callback_requested") })
	var callback, next snapshot
	waitFor(t, func() bool {
		calls := f.pending()
		if len(calls) == 2 && calls[0].Waiting && calls[1].Waiting {
			callback, next = calls[0], calls[1]
			return true
		}
		return false
	})
	if callback.Parent != first.ID || callback.Ticket != first.Ticket || next.Ticket <= callback.Ticket {
		t.Fatal("lost callback slot")
	}
	st := f.worker(t, 0)
	r := ready(t, st)
	if r.CallId != callback.ID || r.Direction != "outbound" {
		t.Fatalf("out of order %v", r)
	}
	waitFor(t, func() bool { return f.status(callback.ID, "ringing") })
	f.x.events <- ari.Event{Type: "ChannelDestroyed", Channel: ari.Channel{ID: "out-" + callback.ID}, Cause: 17}
	waitFor(t, func() bool { return f.status(callback.ID, "busy") })
	cmd, err := st.Recv()
	if err != nil || cmd.GetRelease().GetCallId() != callback.ID {
		t.Fatal("leaked reservation")
	}
	r = ready(t, st)
	if r.CallId != next.ID || r.Direction != "inbound" {
		t.Fatal("wrong FIFO successor")
	}
	f.attach(t, st, r)
	f.x.events <- ari.Event{Type: "StasisEnd", Channel: ari.Channel{ID: "second"}}
	waitFor(t, func() bool { return len(f.pending()) == 0 })
	f.x.mu.Lock()
	defer f.x.mu.Unlock()
	if len(f.x.dials) != 2 {
		t.Errorf("duplicate callback: %v", f.x.dials)
	}
}
