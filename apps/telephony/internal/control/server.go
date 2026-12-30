package control

import (
	"context"
	"errors"
	"log"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	pb "github.com/fatihguzeldev/ayerf/apps/telephony/gen/telephony/v1"
	voice "github.com/fatihguzeldev/ayerf/apps/telephony/gen/voice/v1"
	"github.com/fatihguzeldev/ayerf/apps/telephony/internal/ari"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Options struct {
	Backend, Router, Key, Token, Domain string
	Initial                             ari.Config
	Queue                               time.Duration
	MaxSessions                         int
}

type Server struct {
	pb.UnimplementedTelephonyServer
	voice.UnimplementedVoiceServer
	Options
	db                       *pgxpool.Pool
	ctx                      context.Context
	ari                      atomic.Pointer[ari.Client]
	connected                atomic.Bool
	changes                  sync.Mutex
	stopARI                  context.CancelFunc
	calls, channels, workers sync.Map
	requests                 chan struct{}
}

type call struct {
	snapshot
	s                           *Server
	a                           *ari.Client
	inbox                       chan func(*call)
	closed                      chan struct{}
	mediaUp, attached, prepared bool
	result                      chan string
}

func (s *Server) Start(ctx context.Context) error {
	s.ctx = ctx
	if err := s.acquire(ctx); err != nil {
		return err
	}
	cfg := s.Initial
	var remote ari.Config
	if err := s.json("GET", s.Backend+"/internal/server", s.Key, nil, &remote); err == nil {
		cfg = remote
	}
	if !cfg.Valid(s.Initial.URL) {
		return errors.New("invalid ARI configuration")
	}
	s.ari.Store(&ari.Client{Config: cfg})
	for _, state := range s.pending() {
		s.spawn(state)
	}
	s.listen(cfg)
	go s.schedule()
	go s.deliver()
	for range 4 {
		go s.upload()
	}
	return nil
}

func (s *Server) listen(cfg ari.Config) {
	if s.stopARI != nil {
		s.stopARI()
	}
	s.connected.Store(false)
	ctx, cancel := context.WithCancel(s.ctx)
	s.stopARI = cancel
	a := &ari.Client{Config: cfg}
	s.ari.Store(a)
	go func() {
		for ctx.Err() == nil {
			err := a.Events(ctx, func(up bool) bool {
				if ctx.Err() != nil {
					return false
				}
				if up {
					if !s.reconcile(a) {
						log.Print("ARI reconciliation failed")
						return false
					}
					s.connected.Store(true)
					s.wake()
				} else {
					s.connected.Store(false)
				}
				return true
			}, s.dispatch)
			if ctx.Err() == nil {
				log.Print(err)
				time.Sleep(time.Second)
			}
		}
	}()
}

func (s *Server) spawn(state snapshot) *call {
	c := &call{snapshot: state, s: s, a: s.ari.Load(), inbox: make(chan func(*call), 128), closed: make(chan struct{})}
	s.calls.Store(c.ID, c)
	for _, id := range []string{c.Phone, c.Media, c.Human, c.Playback} {
		c.observe(id)
	}
	go func() {
		defer close(c.closed)
		defer s.calls.Delete(c.ID)
		tick := time.NewTicker(250 * time.Millisecond)
		defer tick.Stop()
		for !c.Done {
			select {
			case <-s.ctx.Done():
				return
			case f := <-c.inbox:
				f(c)
			case now := <-tick.C:
				if !c.Deadline.IsZero() && now.After(c.Deadline) && s.connected.Load() {
					c.timeout()
				}
			}
		}
	}()
	return c
}

func (c *call) observe(id string) {
	if id != "" {
		c.s.channels.Store(id, c)
	}
}
func (c *call) forget(id string) {
	if id != "" {
		c.s.channels.CompareAndDelete(id, c)
	}
}
func (c *call) send(f func(*call)) {
	select {
	case c.inbox <- f:
	case <-c.closed:
	case <-c.s.ctx.Done():
	}
}

func (s *Server) wake() {
	select {
	case s.requests <- struct{}{}:
	default:
	}
}
func (s *Server) schedule() {
	tick := time.NewTicker(500 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-s.requests:
		case <-tick.C:
		}
		if !s.connected.Load() {
			continue
		}
		rows, err := s.db.Query(s.ctx, "SELECT id::text FROM telephony.calls WHERE waiting ORDER BY ticket")
		check(err)
		var ids []string
		for rows.Next() {
			var id string
			check(rows.Scan(&id))
			ids = append(ids, id)
		}
		check(rows.Err())
		rows.Close()
	admit:
		for _, id := range ids {
			v, ok := s.calls.Load(id)
			if !ok {
				continue
			}
			c := v.(*call)
			reserved := make(chan bool, 1)
			c.send(func(c *call) {
				ok := c.reserve()
				reserved <- ok || !c.Waiting || c.Recovery
				if ok {
					c.prepare()
				}
			})
			select {
			case <-s.ctx.Done():
				return
			case <-c.closed:
			case ok := <-reserved:
				if !ok {
					break admit
				}
			}
		}
	}
}

var number = regexp.MustCompile(`^[0-9]{1,15}$`)

func (s *Server) inbound(id string, args []string) {
	if len(args) < 3 || args[0] != "trunk" {
		return
	}
	line, target := strings.TrimPrefix(args[1], "+"), strings.TrimPrefix(args[2], "+")
	if !number.MatchString(line) || !number.MatchString(target) {
		s.ari.Load().Hangup(id)
		return
	}
	s.changes.Lock()
	defer s.changes.Unlock()
	if _, exists := s.channels.Load(id); exists {
		return
	}
	state := snapshot{ID: uuid.NewString(), Phone: id, Number: line, Target: target, Direction: "inbound"}
	if s.insert(&state) {
		s.spawn(state).send(func(c *call) { c.register() })
	}
}

func (s *Server) dispatch(e ari.Event) {
	id := e.Channel.ID
	switch e.Type {
	case "Dial":
		if e.DialStatus == "" {
			return
		}
		id = e.Peer.ID
	case "PlaybackFinished":
		id = e.Playback.ID
	case "StasisStart", "StasisEnd", "ChannelDtmfReceived", "ChannelDestroyed":
	default:
		return
	}
	if v, ok := s.channels.Load(id); ok {
		v.(*call).send(func(c *call) { c.handle(id, e) })
	} else if e.Type == "StasisStart" {
		if len(e.Args) > 0 && e.Args[0] == "trunk" {
			s.inbound(id, e.Args)
		} else if len(e.Args) > 0 && (e.Args[0] == "human" || e.Args[0] == "outbound" || e.Args[0] == "media") {
			go s.ari.Load().Hangup(id)
		}
	}
}

func (s *Server) reconcile(a *ari.Client) bool {
	channels, bridges, err := a.Snapshot()
	if err != nil {
		return false
	}
	live := map[string]ari.Channel{}
	for _, ch := range channels {
		live[ch.ID] = ch
	}
	members := map[string][]string{}
	for _, b := range bridges {
		members[b.ID] = b.Channels
	}
	s.calls.Range(func(_, value any) bool {
		value.(*call).send(func(c *call) { c.reconcile(live, members) })
		return true
	})
	for _, ch := range channels {
		if ch.Dialplan.AppName == "Stasis" {
			app, args, _ := strings.Cut(ch.Dialplan.AppData, ",")
			if app == a.App {
				s.inbound(ch.ID, strings.Split(args, ","))
			}
		}
	}
	return true
}

func (c *call) reconcile(live map[string]ari.Channel, members map[string][]string) {
	if c.CallbackID != "" {
		c.finish("callback_requested")
		return
	}
	if c.Closing {
		c.finish(c.endStatus())
		return
	}
	if c.Status == "" {
		c.register()
		return
	}
	if c.Direction == "outbound" && c.Phone == "" && c.Waiting {
		return
	}
	phone, exists := live[c.Phone]
	if !exists {
		if c.Phone == "" && c.Direction == "outbound" {
			c.finish("cancelled")
			return
		}
		c.finish(c.endStatus())
		return
	}
	if c.Status == "transferred" {
		if !slices.Contains(members[c.Bridge], c.Human) || !slices.Contains(members[c.Bridge], c.Phone) {
			c.finish("completed")
		}
		return
	}
	if c.Status == "transferring" {
		if ch, ok := live[c.Human]; !ok {
			c.transferFailed("failed")
		} else if ch.State == "Up" {
			c.handoff()
			return
		}
	}
	if c.Worker == "" {
		if c.LostMedia != "" {
			c.lost()
		}
		return
	}
	if !c.currentWorker() {
		c.lost()
		return
	}
	if !c.Answered && c.Direction == "outbound" && phone.State == "Up" {
		c.outboundAnswered()
		return
	}
	if c.Connected {
		b, ok := members[c.Bridge]
		if !ok || !slices.Contains(b, c.Media) || !slices.Contains(b, c.Phone) {
			c.lost()
		}
	} else if ch, ok := live[c.Media]; ok && ch.State == "Up" {
		c.mediaUp = true
		c.connect()
	}
}
