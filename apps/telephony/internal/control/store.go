package control

import (
	"context"
	_ "embed"
	"errors"
	"log"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed schema.sql
var schema string

// One actor owns this snapshot from insertion through teardown.
type snapshot struct {
	ID, Workspace, Number, Target, Direction, Parent      string
	Ticket                                                int64
	Status                                                string
	Sequence                                              int
	Phone, Bridge, Media, Human, Playback, LostMedia      string
	Worker, Session, Previous, LastWorker                 string
	Epoch                                                 uint32
	Waiting, Answered, Connected, Done, Recovery, Closing bool
	Tracks                                                []string
	Deadline                                              time.Time
	TransferID                                            string
	Outcomes                                              map[string]string
	CallbackID                                            string
}

type event struct {
	ID       string    `json:"event_id"`
	Sequence int       `json:"sequence"`
	Status   string    `json:"status"`
	Detail   string    `json:"detail,omitempty"`
	Worker   string    `json:"worker_id,omitempty"`
	Epoch    uint32    `json:"epoch,omitempty"`
	At       time.Time `json:"at"`
}

// Fail closed on lost ownership or persistence. Rehydrate from committed snapshots on restart.
func check(err error) {
	if err != nil {
		log.Fatalf("telephony persistence error: %v", err)
	}
}

func (s *Server) acquire(ctx context.Context) error {
	conn, err := s.db.Acquire(ctx)
	if err != nil {
		return err
	}
	var ok bool
	err = conn.QueryRow(ctx, "select pg_try_advisory_lock(913016202)").Scan(&ok)
	if err != nil || !ok {
		conn.Release()
		return errors.New("telephony ownership unavailable")
	}
	_, err = conn.Exec(ctx, schema)
	if err != nil {
		return err
	}
	_, err = conn.Exec(ctx, "update telephony.workers set ready=false,drained=false,heartbeat='-infinity'")
	if err != nil {
		return err
	}
	go func() {
		defer conn.Release()
		for {
			select {
			case <-ctx.Done():
				conn.Conn().Close(context.Background())
				return
			case <-time.After(time.Second):
				ping, cancel := context.WithTimeout(ctx, 2*time.Second)
				err := conn.Ping(ping)
				cancel()
				if ctx.Err() == nil {
					check(err)
				}
			}
		}
	}()
	return nil
}

func (s *Server) insert(c *snapshot) bool {
	err := s.db.QueryRow(s.ctx, `INSERT INTO telephony.calls(id,parent_id,ticket,state)
 VALUES($1,nullif($2,'')::uuid,COALESCE(nullif($3,0),nextval('telephony.calls_ticket_seq')),$4)
 ON CONFLICT DO NOTHING RETURNING ticket`, c.ID, c.Parent, c.Ticket, c).Scan(&c.Ticket)
	if errors.Is(err, pgx.ErrNoRows) {
		return false
	}
	check(err)
	return true
}

func (s *Server) lookup(id string) (snapshot, bool) {
	var c snapshot
	var ticket int64
	err := s.db.QueryRow(s.ctx, "SELECT state,ticket FROM telephony.calls WHERE id=$1", id).Scan(&c, &ticket)
	if errors.Is(err, pgx.ErrNoRows) {
		return c, false
	}
	check(err)
	c.Ticket = ticket
	return c, true
}

func (s *Server) pending() []snapshot {
	rows, err := s.db.Query(s.ctx, "SELECT state,ticket FROM telephony.calls WHERE NOT done ORDER BY ticket")
	check(err)
	defer rows.Close()
	var calls []snapshot
	for rows.Next() {
		var c snapshot
		var ticket int64
		check(rows.Scan(&c, &ticket))
		c.Ticket = ticket
		calls = append(calls, c)
	}
	check(rows.Err())
	return calls
}

func (c *call) save(status, detail string) {
	tx, err := c.s.db.Begin(c.s.ctx)
	check(err)
	c.persist(tx, status, detail)
	check(tx.Commit(c.s.ctx))
}

// A ticket leaves the queue, acquires its single live assignment and emits its event in one transaction.
func (c *call) persist(tx pgx.Tx, status, detail string) {
	ctx := c.s.ctx
	if status != "" {
		c.Status = status
		c.Sequence++
		e := event{uuid.NewString(), c.Sequence, status, detail, c.Worker, c.Epoch, time.Now().UTC()}
		_, err := tx.Exec(ctx, "INSERT INTO telephony.events(id,call_id,sequence,payload) VALUES ($1,$2,$3,$4)", e.ID, c.ID, c.Sequence, e)
		check(err)
	}
	_, err := tx.Exec(ctx, `UPDATE telephony.calls SET state=$2,done=$3,waiting=$4,connected=$5,
 worker_id=nullif($6,''),session=nullif($7,'')::uuid,epoch=$8,media=nullif($9,''),
 routed=CASE WHEN epoch=$8 THEN routed ELSE false END WHERE id=$1`,
		c.ID, &c.snapshot, c.Done, c.Waiting, c.Connected, c.Worker, c.Session, c.Epoch, c.Media)
	check(err)
	if c.Done {
		for _, track := range c.Tracks {
			_, err := tx.Exec(ctx, "INSERT INTO telephony.recordings(call_id,track) VALUES ($1,$2) ON CONFLICT DO NOTHING", c.ID, track)
			check(err)
		}
	}
	if status != "" {
		log.Printf("call=%s epoch=%d worker=%s event=%s", c.ID, c.Epoch, c.Worker, status)
	}
}

func (c *call) reserve() bool {
	if !c.Waiting || c.Done || !c.s.connected.Load() {
		return false
	}
	ctx := c.s.ctx
	tx, err := c.s.db.Begin(ctx)
	check(err)
	defer tx.Rollback(ctx)
	// The scheduler visits tickets serially. Lock the worker against a simultaneous drain.
	var worker, session string
	err = tx.QueryRow(ctx, `SELECT w.id,w.session::text FROM telephony.workers w
 CROSS JOIN LATERAL (SELECT count(*) n FROM telephony.calls WHERE worker_id=w.id) used
 WHERE w.ready AND NOT w.draining AND w.heartbeat > now()-interval '8 seconds'
 AND greatest(used.n,w.occupied)<w.capacity AND w.id<>$1
 AND (SELECT count(*) FROM telephony.calls WHERE worker_id IS NOT NULL)<$2
 ORDER BY used.n,w.id LIMIT 1 FOR UPDATE OF w`, c.Previous, c.s.MaxSessions).Scan(&worker, &session)
	if errors.Is(err, pgx.ErrNoRows) {
		return false
	}
	check(err)
	c.Worker, c.Session, c.LastWorker = worker, session, worker
	c.Epoch++
	c.Media = "media-" + uuid.NewString()
	c.Waiting = false
	c.Deadline = time.Now().Add(12 * time.Second)
	c.persist(tx, "reserved", "")
	check(tx.Commit(ctx))
	return true
}

func New(db *pgxpool.Pool, opts Options) *Server {
	return &Server{db: db, Options: opts, requests: make(chan struct{}, 1)}
}
