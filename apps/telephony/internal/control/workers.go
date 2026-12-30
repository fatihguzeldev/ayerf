package control

import (
	"context"
	"regexp"
	"time"

	pb "github.com/fatihguzeldev/ayerf/apps/telephony/gen/telephony/v1"
	voice "github.com/fatihguzeldev/ayerf/apps/telephony/gen/voice/v1"
	"github.com/google/uuid"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

var workerID = regexp.MustCompile(`^voice-worker-(0|[1-9][0-9]{0,3})$`)

type worker struct {
	session  string
	commands chan *voice.Command
}

func (s *Server) Connect(stream grpc.BidiStreamingServer[voice.WorkerEvent, voice.Command]) error {
	first, err := stream.Recv()
	if err != nil {
		return err
	}
	hello := first.GetHello()
	if hello == nil || !workerID.MatchString(hello.WorkerId) || hello.Capacity == 0 || hello.Capacity > 1000 {
		return invalid
	}
	id := hello.WorkerId
	expected := id + "." + s.Domain + ":7861"
	if s.Domain == "localhost" {
		expected = "127.0.0.1:7861"
	}
	if hello.Address != expected {
		return invalid
	}

	w := &worker{uuid.NewString(), make(chan *voice.Command, 256)}
	if _, loaded := s.workers.LoadOrStore(id, w); loaded {
		return status.Error(codes.AlreadyExists, "worker already registered")
	}
	var draining bool
	err = s.db.QueryRow(s.ctx, `INSERT INTO telephony.workers(id,session,address,capacity) VALUES ($1,$2,$3,$4)
 ON CONFLICT (id) DO UPDATE SET session=$2,address=$3,capacity=$4,ready=false,drained=false,heartbeat='-infinity'
 RETURNING draining`, id, w.session, hello.Address, hello.Capacity).Scan(&draining)
	check(err)
	defer s.offline(id, w)
	s.setDrain(w, draining)

	ctx, cancel := context.WithCancel(stream.Context())
	defer cancel()
	events := make(chan *voice.WorkerEvent)
	go func() {
		defer close(events)
		for {
			e, err := stream.Recv()
			if err != nil {
				return
			}
			select {
			case events <- e:
			case <-ctx.Done():
				return
			}
		}
	}()
	timer := time.NewTimer(8 * time.Second)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-timer.C:
			return status.Error(codes.DeadlineExceeded, "worker heartbeat expired")
		case command := <-w.commands:
			if err := stream.Send(command); err != nil {
				return err
			}
		case event, ok := <-events:
			if !ok {
				return nil
			}
			if heartbeat := event.GetHeartbeat(); heartbeat != nil {
				if heartbeat.Occupied > hello.Capacity {
					return invalid
				}
				timer.Reset(8 * time.Second)
				_, err := s.db.Exec(s.ctx, `UPDATE telephony.workers SET ready=$3,occupied=$4,
     drained=draining AND $5 AND $4=0,heartbeat=now() WHERE id=$1 AND session=$2`,
					id, w.session, heartbeat.Ready, heartbeat.Occupied, heartbeat.Draining)
				check(err)
				if heartbeat.Ready {
					s.wake()
				}
				continue
			}
			assignment := event.GetReady()
			if assignment == nil {
				assignment = event.GetAttached()
			}
			if assignment == nil {
				assignment = event.GetFailed()
			}
			if assignment == nil {
				return invalid
			}
			if v, ok := s.calls.Load(assignment.CallId); ok {
				v.(*call).send(func(c *call) {
					if c.Session != w.session || c.Epoch != assignment.Epoch {
						return
					}
					switch {
					case event.GetFailed() != nil:
						c.lost()
					case event.GetReady() != nil:
						c.ready()
					case event.GetAttached() != nil:
						c.attached = true
						c.connect()
					}
				})
			}
		}
	}
}

func (s *Server) offline(id string, w *worker) {
	if s.ctx.Err() == nil {
		_, err := s.db.Exec(s.ctx, "UPDATE telephony.workers SET ready=false,heartbeat='-infinity' WHERE id=$1 AND session=$2", id, w.session)
		check(err)
	}
	s.workers.CompareAndDelete(id, w)
	s.calls.Range(func(_, v any) bool {
		v.(*call).send(func(c *call) {
			if c.Session == w.session {
				c.lost()
			}
		})
		return true
	})
}

func (s *Server) setDrain(w *worker, draining bool) bool {
	select {
	case w.commands <- &voice.Command{Action: &voice.Command_Drain{Drain: draining}}:
		return true
	default:
		return false
	}
}

func (s *Server) Drain(ctx context.Context, r *pb.DrainRequest) (*pb.DrainResponse, error) {
	if !workerID.MatchString(r.WorkerId) {
		return nil, invalid
	}
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return nil, unavailable
	}
	defer tx.Rollback(ctx)
	var empty, changed bool
	if err = tx.QueryRow(ctx, `SELECT draining<>$2 FROM telephony.workers WHERE id=$1 FOR UPDATE`, r.WorkerId, r.Draining).Scan(&changed); err != nil {
		return nil, unavailable
	}
	err = tx.QueryRow(ctx, `UPDATE telephony.workers SET draining=$2,drained=drained AND NOT $3
 WHERE id=$1 RETURNING drained AND heartbeat>now()-interval '8 seconds'
 AND NOT EXISTS(SELECT FROM telephony.calls WHERE worker_id=$1)`, r.WorkerId, r.Draining, changed).Scan(&empty)
	if err != nil || tx.Commit(ctx) != nil {
		return nil, unavailable
	}
	w, ok := s.workers.Load(r.WorkerId)
	if !ok || !s.setDrain(w.(*worker), r.Draining) {
		return nil, unavailable
	}
	return &pb.DrainResponse{Empty: empty}, nil
}

func (c *call) currentWorker() bool {
	v, ok := c.s.workers.Load(c.Worker)
	return ok && v.(*worker).session == c.Session
}
func (c *call) command(cmd *voice.Command) bool {
	v, ok := c.s.workers.Load(c.Worker)
	if !ok || v.(*worker).session != c.Session {
		return false
	}
	select {
	case v.(*worker).commands <- cmd:
		return true
	default:
		return false
	}
}
func (c *call) assignment() *voice.Assignment { return &voice.Assignment{CallId: c.ID, Epoch: c.Epoch} }

func (c *call) prepare() {
	c.observe(c.Media)
	caller := c.Target
	if c.Direction == "outbound" {
		caller = c.Number
	}
	sent := c.command(&voice.Command{Action: &voice.Command_Reserve{Reserve: &voice.Reserve{
		CallId: c.ID, Epoch: c.Epoch, ChannelId: c.Media, Number: c.Number, Caller: caller, Direction: c.Direction,
		Recovery: c.Recovery, WorkspaceId: c.Workspace, WorkerId: c.Worker, Target: c.Target,
	}}})
	if !sent {
		c.lost()
	}
}
