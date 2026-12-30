package control

import (
	"context"
	"fmt"
	"net/http"

	pb "github.com/fatihguzeldev/ayerf/apps/telephony/gen/telephony/v1"
	voice "github.com/fatihguzeldev/ayerf/apps/telephony/gen/voice/v1"
	"github.com/fatihguzeldev/ayerf/apps/telephony/internal/ari"
	"github.com/fatihguzeldev/ayerf/apps/telephony/internal/service"
	"github.com/google/uuid"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

var (
	invalid     = status.Error(codes.InvalidArgument, "invalid command")
	unavailable = status.Error(codes.Unavailable, "service unavailable")
	conflict    = status.Error(codes.FailedPrecondition, "inactive or conflicting command")
	denied      = status.Error(codes.Unauthenticated, "service authentication required")
)

func (s *Server) RPC() *grpc.Server {
	authorized := func(ctx context.Context) bool {
		auth := metadata.ValueFromIncomingContext(ctx, "authorization")
		return len(auth) == 1 && service.Matches(auth[0], "Bearer "+s.Key)
	}
	server := grpc.NewServer(grpc.MaxRecvMsgSize(64<<10),
		grpc.UnaryInterceptor(func(ctx context.Context, req any, _ *grpc.UnaryServerInfo, h grpc.UnaryHandler) (any, error) {
			if !authorized(ctx) {
				return nil, denied
			}
			return h(ctx, req)
		}),
		grpc.StreamInterceptor(func(srv any, ss grpc.ServerStream, _ *grpc.StreamServerInfo, h grpc.StreamHandler) error {
			if !authorized(ss.Context()) {
				return denied
			}
			return h(srv, ss)
		}))
	pb.RegisterTelephonyServer(server, s)
	voice.RegisterVoiceServer(server, s)
	return server
}

func (s *Server) Configure(ctx context.Context, r *pb.ConfigureRequest) (*pb.ConfigureResponse, error) {
	cfg := ari.Config{URL: r.AriUrl, User: r.AriUser, Password: r.AriPassword, App: r.StasisApp, Connection: r.WsConnectionId}
	if !cfg.Valid(s.Initial.URL) {
		return nil, invalid
	}
	s.changes.Lock()
	defer s.changes.Unlock()
	if cfg != s.ari.Load().Config {
		var open bool
		if err := s.db.QueryRow(ctx, "SELECT EXISTS(SELECT FROM telephony.calls WHERE NOT done)").Scan(&open); err != nil {
			return nil, unavailable
		}
		if open {
			return nil, conflict
		}
		s.listen(cfg)
	}
	return &pb.ConfigureResponse{}, nil
}

func (s *Server) GetStatus(ctx context.Context, _ *pb.GetStatusRequest) (*pb.GetStatusResponse, error) {
	result := &pb.GetStatusResponse{Connected: s.connected.Load()}
	err := s.db.QueryRow(ctx, `SELECT count(*) FILTER(WHERE connected AND worker_id IS NOT NULL),
 count(*) FILTER(WHERE NOT connected AND worker_id IS NOT NULL),
 count(*) FILTER(WHERE waiting AND parent_id IS NULL),
 count(*) FILTER(WHERE waiting AND parent_id IS NOT NULL)
 FROM telephony.calls WHERE NOT done`).Scan(&result.Active, &result.Reserved, &result.Queued, &result.Callbacks)
	if err != nil {
		return nil, unavailable
	}
	rows, err := s.db.Query(ctx, `SELECT w.id,w.capacity,w.occupied,w.ready,w.draining,
  (SELECT count(*) FROM telephony.calls WHERE worker_id=w.id)
  FROM telephony.workers w WHERE heartbeat>now()-interval '8 seconds' ORDER BY id`)
	if err != nil {
		return nil, unavailable
	}
	defer rows.Close()
	for rows.Next() {
		w := &pb.Worker{}
		if err := rows.Scan(&w.WorkerId, &w.Capacity, &w.Occupied, &w.Ready, &w.Draining, &w.Assigned); err != nil {
			return nil, unavailable
		}
		if w.Ready && !w.Draining {
			result.Capacity += w.Capacity
			result.ReadyWorkers++
		}
		result.Workers = append(result.Workers, w)
	}
	result.Capacity = min(result.Capacity, uint32(s.MaxSessions))
	if rows.Err() != nil {
		return nil, unavailable
	}
	return result, nil
}

func (s *Server) Ready() bool { return s.connected.Load() }
func (s *Server) Metrics(w http.ResponseWriter, r *http.Request) {
	st, err := s.GetStatus(r.Context(), nil)
	if err != nil {
		w.WriteHeader(503)
		return
	}
	connected := 0
	if st.Connected {
		connected = 1
	}
	fmt.Fprintf(w, "ayerf_ari_connected %d\nayerf_workers_ready %d\nayerf_capacity %d\nayerf_active %d\nayerf_reserved %d\nayerf_queued %d\nayerf_callbacks %d\n", connected, st.ReadyWorkers, st.Capacity, st.Active, st.Reserved, st.Queued, st.Callbacks)
	for _, worker := range st.Workers {
		fmt.Fprintf(w, "ayerf_worker_assigned{worker=%q} %d\n", worker.WorkerId, worker.Assigned)
	}
}

func validID(id string) bool {
	parsed, err := uuid.Parse(id)
	return err == nil && parsed.String() == id
}
func (s *Server) Dial(ctx context.Context, r *pb.DialRequest) (*pb.DialResponse, error) {
	if !validID(r.CallId) || !validID(r.WorkspaceId) || !number.MatchString(r.Number) || r.Target != "1001" {
		return nil, invalid
	}
	s.changes.Lock()
	defer s.changes.Unlock()
	if c, ok := s.lookup(r.CallId); ok {
		if c.Workspace != r.WorkspaceId || c.Number != r.Number || c.Target != r.Target || c.Direction != "outbound" || c.Parent != "" {
			return nil, conflict
		}
		return &pb.DialResponse{Status: c.Status}, nil
	}
	if !s.connected.Load() {
		return nil, conflict
	}
	state := snapshot{ID: r.CallId, Workspace: r.WorkspaceId, Number: r.Number, Target: r.Target, Direction: "outbound"}
	if !s.insert(&state) {
		return nil, conflict
	}
	s.spawn(state).send(func(c *call) { c.register() })
	return &pb.DialResponse{Status: "requested"}, nil
}

func (s *Server) Hangup(ctx context.Context, r *pb.HangupRequest) (*pb.HangupResponse, error) {
	if !validID(r.CallId) || !validID(r.WorkspaceId) {
		return nil, invalid
	}
	state, ok := s.lookup(r.CallId)
	if !ok || state.Workspace != r.WorkspaceId {
		return nil, conflict
	}
	if v, ok := s.calls.Load(r.CallId); ok {
		c := v.(*call)
		c.send(func(c *call) { c.finish("cancelled") })
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-c.closed:
		}
	}
	return &pb.HangupResponse{}, nil
}

func (s *Server) Transfer(ctx context.Context, r *pb.TransferRequest) (*pb.TransferResponse, error) {
	if !validID(r.CallId) || !validID(r.WorkspaceId) || r.OperationId == "" || len(r.OperationId) > 256 || r.Target != "1002" || r.Epoch == 0 {
		return nil, invalid
	}
	state, ok := s.lookup(r.CallId)
	if !ok || state.Workspace != r.WorkspaceId || r.Epoch != state.Epoch {
		return nil, conflict
	}
	if result, ok := state.Outcomes[r.OperationId]; ok {
		return &pb.TransferResponse{Status: result}, nil
	}
	v, ok := s.calls.Load(r.CallId)
	if !ok {
		return nil, conflict
	}
	c := v.(*call)
	result := make(chan string, 1)
	c.send(func(c *call) {
		if prior, ok := c.Outcomes[r.OperationId]; ok {
			result <- prior
			return
		}
		if r.Epoch != c.Epoch || !c.Connected || c.TransferID != "" || c.Worker == "" {
			result <- ""
			return
		}
		c.result = result
		c.transfer(r.OperationId, r.Target)
	})
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-c.closed:
		return &pb.TransferResponse{Status: "cancelled"}, nil
	case outcome := <-result:
		if outcome == "" {
			return nil, conflict
		}
		return &pb.TransferResponse{Status: outcome}, nil
	}
}

func (s *Server) Validate(ctx context.Context, r *pb.ValidateRequest) (*pb.ValidateResponse, error) {
	if !validID(r.CallId) || r.Epoch == 0 || !workerID.MatchString(r.WorkerId) {
		return nil, invalid
	}
	var valid bool
	err := s.db.QueryRow(ctx, `SELECT EXISTS(SELECT FROM telephony.calls c LEFT JOIN telephony.workers w ON c.session=w.session AND c.worker_id=w.id
 WHERE c.id=$1 AND c.epoch=$2 AND ((w.id=$3 AND w.heartbeat>now()-interval '8 seconds')
 OR ($4 AND (c.done OR c.state->>'Closing'='true' OR c.state->>'Status'='transferred') AND c.state->>'LastWorker'=$3)))`, r.CallId, r.Epoch, r.WorkerId, r.AllowFinal).Scan(&valid)
	if err != nil {
		return nil, unavailable
	}
	return &pb.ValidateResponse{Valid: valid}, nil
}

func (s *Server) Route(ctx context.Context, r *pb.RouteRequest) (*pb.RouteResponse, error) {
	result := &pb.RouteResponse{}
	var err error
	if id := r.GetChannelId(); id != "" {
		// Only the first socket can claim an assigned channel.
		err = s.db.QueryRow(ctx, `UPDATE telephony.calls c SET routed=true FROM telephony.workers w
   WHERE c.media=$1 AND NOT c.routed AND c.worker_id=w.id AND c.session=w.session
   AND w.heartbeat>now()-interval '8 seconds' RETURNING w.address,c.id::text,c.epoch`, id).Scan(&result.Address, &result.CallId, &result.Epoch)
	} else if res := r.GetReservation(); res != nil && validID(res.CallId) {
		err = s.db.QueryRow(ctx, `SELECT w.address,c.id::text,c.epoch FROM telephony.calls c
   JOIN telephony.workers w ON c.worker_id=w.id AND c.session=w.session
   WHERE c.id=$1 AND c.epoch=$2 AND w.heartbeat>now()-interval '8 seconds'`, res.CallId, res.Epoch).Scan(&result.Address, &result.CallId, &result.Epoch)
	} else {
		return nil, invalid
	}
	if err != nil {
		return nil, conflict
	}
	return result, nil
}
