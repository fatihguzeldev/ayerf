package control

import (
	"log"
	"slices"
	"strconv"
	"time"

	voice "github.com/fatihguzeldev/ayerf/apps/telephony/gen/voice/v1"
	"github.com/fatihguzeldev/ayerf/apps/telephony/internal/ari"
	"github.com/google/uuid"
)

func (c *call) ready() {
	if c.prepared || c.Status != "reserved" {
		return
	}
	c.prepared = true
	// Reserve the replacement immediately, but let the announcement finish
	// before contacting the router. K3s may still route to the failed pod.
	if c.Recovery && c.Playback != "" {
		return
	}
	c.route()
}

func (c *call) route() {
	err := c.s.json("POST", c.s.Router+"/prefetch", c.s.Token, map[string]any{"call_id": c.ID, "epoch": c.Epoch}, nil)
	if err != nil {
		log.Printf("call=%s prefetch failed: %v", c.ID, err)
		c.lost()
		return
	}
	if c.Direction == "outbound" && !c.Answered {
		c.Phone = "out-" + c.ID
		c.observe(c.Phone)
		c.Deadline = time.Now().Add(28 * time.Second)
		// Persist the attempt before touching ARI. A missing channel after a reconnect never permits redial.
		c.save("ringing", "")
		if err = c.a.Originate(c.Phone, "PJSIP/"+c.Target, "outbound", c.Number, "25", nil); err != nil {
			log.Printf("call=%s unconfirmed originate: %v", c.ID, err)
		}
		return
	}
	c.openMedia()
}

func (c *call) outboundAnswered() {
	if c.Answered || c.Status != "ringing" || c.Worker == "" {
		return
	}
	c.Answered = true
	c.save("answered", "")
	c.openMedia()
}

func (c *call) openMedia() {
	if c.Bridge == "" {
		c.Bridge = "bridge-" + c.ID
		c.save("", "")
		if err := c.a.CreateBridge(c.Bridge); err != nil {
			c.finish("failed")
			return
		}
	}
	c.Deadline = time.Now().Add(10 * time.Second)
	caller := c.Target
	if c.Direction == "outbound" {
		caller = c.Number
	}
	err := c.a.Media(c.Media, map[string]string{
		"CALL_ID": c.ID, "NUMBER": c.Number, "DIALED_NUMBER": c.Number, "CALLER_NUMBER": caller,
		"DIRECTION": c.Direction, "EPOCH": strconv.Itoa(int(c.Epoch)),
	})
	if err != nil {
		log.Printf("call=%s WebSocket originate: %v", c.ID, err)
		c.lost()
	}
}

func (c *call) handle(id string, e ari.Event) {
	switch e.Type {
	case "ChannelDtmfReceived":
		if id == c.Phone && e.Digit == "1" && c.Status == "callback_offered" && c.CallbackID == "" {
			c.CallbackID = uuid.NewString()
			c.Deadline = time.Now().Add(8 * time.Second)
			c.save("", "")
			c.stopPrompt()
			if !c.prompt("confirmed") {
				c.finish("callback_requested")
			}
		}
	case "PlaybackFinished":
		if id != c.Playback {
			return
		}
		c.forget(id)
		c.Playback = ""
		switch {
		case c.CallbackID != "":
			c.finish("callback_requested")
		case c.Status == "queued":
			c.a.Action(c.Phone, "moh")
		case c.Recovery && c.Status == "reserved" && c.prepared:
			c.route()
		}
	case "StasisStart":
		switch id {
		case c.Media:
			c.mediaUp = true
			c.connect()
		case c.Phone:
			if c.Direction == "outbound" {
				c.outboundAnswered()
			}
		case c.Human:
			c.handoff()
		}
	case "Dial":
		if id != c.Human && id != c.Phone {
			return
		}
		// Asterisk sends NOANSWER for SIP 603 too. ChannelDestroyed carries the final cause.
		outcome := map[string]string{"BUSY": "busy", "CHANUNAVAIL": "rejected", "CONGESTION": "rejected", "CANCEL": "cancelled"}[e.DialStatus]
		if outcome != "" {
			c.ended(id, outcome)
		}
	case "ChannelDestroyed", "StasisEnd":
		reason := "timeout"
		switch e.Cause {
		case 17:
			reason = "busy"
		case 21:
			reason = "rejected"
		}
		c.ended(id, reason)
	}
}

func (c *call) endStatus() string {
	if c.CallbackID != "" {
		return "callback_requested"
	}
	if c.Connected || c.Recovery || c.Status == "transferred" {
		return "completed"
	}
	if c.Direction == "outbound" {
		return "no_answer"
	}
	return "abandoned"
}

func (c *call) ended(id, reason string) {
	if id == "" {
		return
	}
	switch id {
	case c.Phone:
		if c.Direction == "outbound" && !c.Answered && reason == "busy" {
			c.finish("busy")
		} else {
			c.finish(c.endStatus())
		}
	case c.Media:
		c.lost()
	case c.Human:
		if c.Status == "transferred" {
			c.finish("completed")
		} else {
			c.transferFailed(reason)
		}
	}
}

func (c *call) connect() {
	if c.Connected || !c.attached || !c.mediaUp || c.Media == "" || (c.Recovery && c.Playback != "") {
		return
	}
	c.stopPrompt()
	if !c.Answered {
		if c.Direction == "outbound" || c.a.Action(c.Phone, "answer") != nil {
			c.finish("failed")
			return
		}
		c.Answered = true
		c.save("answered", "")
	}
	b, err := c.a.Bridge(c.Bridge)
	if ari.Missing(err) && c.Recovery {
		err = c.a.CreateBridge(c.Bridge)
	}
	if err == nil && !slices.Contains(b.Channels, c.Phone) {
		err = c.a.Add(c.Bridge, c.Phone)
	}
	if err == nil {
		err = c.a.Add(c.Bridge, c.Media)
	}
	if err != nil {
		log.Printf("call=%s bridge failed: %v", c.ID, err)
		c.lost()
		return
	}
	if len(c.Tracks) == 0 {
		for _, pair := range [][2]string{{"caller", "in"}, {"agent", "out"}} {
			if err = c.a.Record(c.Phone, c.ID+"-"+pair[0], pair[1]); err != nil {
				log.Printf("call=%s recording %s: %v", c.ID, pair[0], err)
				c.finish("failed")
				return
			}
			c.Tracks = append(c.Tracks, pair[0])
		}
	}
	c.Deadline = time.Time{}
	c.Connected = true
	c.save("connected", "")
	if !c.command(&voice.Command{Action: &voice.Command_Start{Start: c.assignment()}}) {
		c.lost()
	}
}

// Detach and verify the old media leg before admitting another worker.
func (c *call) release() bool {
	if c.Worker == "" {
		return c.LostMedia == "" || c.detach(c.LostMedia)
	}
	media := c.Media
	c.forget(media)
	c.command(&voice.Command{Action: &voice.Command_Release{Release: c.assignment()}})
	c.Previous = c.Worker
	if !c.Closing && c.Status != "transferred" {
		// Retain the old leg across a restart until the recovery decision is durable.
		c.LostMedia = media
	}
	c.Worker, c.Session, c.Media = "", "", ""
	c.Connected, c.prepared, c.attached, c.mediaUp = false, false, false, false
	c.save("", "")
	c.s.wake()
	return c.detach(media)
}

func (c *call) detach(media string) bool {
	err := c.a.Hangup(media)
	if c.Closing || c.Status == "transferred" || c.Bridge == "" {
		if err != nil {
			log.Printf("call=%s media hangup failed: %v", c.ID, err)
		}
		return err == nil
	}
	// ARI hangup acknowledges the request before the bridge necessarily changes.
	b, err := c.a.Bridge(c.Bridge)
	if err == nil && slices.Contains(b.Channels, media) {
		c.a.Remove(c.Bridge, media)
		b, err = c.a.Bridge(c.Bridge)
	}
	return ari.Missing(err) || err == nil && !slices.Contains(b.Channels, media)
}

func (c *call) lost() {
	if c.Worker == "" && c.LostMedia == "" {
		return
	}
	if c.TransferID != "" {
		c.transferFailed("failed")
	}
	c.LastWorker = ""
	if !c.release() {
		c.finish("failed")
		return
	}
	if !c.Answered && c.Direction == "outbound" {
		c.finish("failed")
		return
	}
	if !c.Answered {
		if c.a.Action(c.Phone, "answer") != nil {
			c.finish("abandoned")
			return
		}
		c.Answered = true
		c.save("answered", "")
	}
	c.LostMedia = ""
	if c.Recovery {
		c.offer()
		return
	}
	c.Recovery, c.Waiting = true, true
	c.Deadline = time.Now().Add(15 * time.Second)
	c.stopPrompt()
	c.prompt("recovery")
	c.save("recovering", "")
	c.s.wake()
}

func (c *call) prompt(name string) bool {
	c.Playback = uuid.NewString()
	c.observe(c.Playback)
	if err := c.a.Play(c.Phone, c.Playback, name); err != nil {
		log.Printf("call=%s prompt=%s: %v", c.ID, name, err)
		c.forget(c.Playback)
		c.Playback = ""
		return false
	}
	return true
}
func (c *call) stopPrompt() {
	if c.Playback != "" {
		c.forget(c.Playback)
		c.a.Delete("/playbacks/" + c.Playback)
		c.Playback = ""
	}
	if c.Phone != "" && c.Answered {
		c.a.Delete("/channels/" + c.Phone + "/moh")
	}
}
func (c *call) offer() {
	if c.Target != "1001" || c.Parent != "" {
		c.finish("abandoned")
		return
	}
	c.Waiting = false
	c.stopPrompt()
	c.Deadline = time.Now().Add(14 * time.Second)
	c.save("callback_offered", "")
	if !c.prompt("callback") {
		c.finish("abandoned")
	}
}

func (c *call) timeout() {
	switch {
	case c.CallbackID != "":
		c.finish("callback_requested")
	case c.Status == "":
		c.register()
	case c.Status == "transferring":
		c.transferFailed("timeout")
	case c.Status == "callback_offered":
		c.finish("abandoned")
	case c.Worker != "":
		if c.Status == "ringing" && c.Direction == "outbound" {
			c.finish("no_answer")
		} else {
			c.lost()
		}
	case c.Status == "queued" || c.Status == "recovering":
		c.offer()
	case c.Direction == "inbound" && c.Status == "ringing":
		if err := c.a.Action(c.Phone, "answer"); err != nil {
			c.finish("abandoned")
			return
		}
		c.Answered = true
		c.save("answered", "")
		c.Deadline = time.Now().Add(c.s.Queue)
		if !c.prompt("queue") {
			c.a.Action(c.Phone, "moh")
		}
		c.save("queued", "")
	default:
		c.finish("failed")
	}
}

func (c *call) finish(reason string) {
	if c.Done {
		return
	}
	if c.CallbackID != "" {
		reason = "callback_requested"
	}
	c.Closing = true
	c.stopPrompt()
	c.Waiting = false
	if c.TransferID != "" {
		c.resolveTransfer("cancelled")
	}
	c.release()
	c.LostMedia = ""
	for _, track := range c.Tracks {
		name := c.ID + "-" + track
		if err := c.a.Stop(name); err != nil {
			log.Printf("call=%s stop recording: %v", c.ID, err)
		}
		c.a.Hangup(name)
	}
	for _, id := range []string{c.Phone, c.Human} {
		c.forget(id)
		if err := c.a.Hangup(id); err != nil {
			log.Printf("call=%s hangup failed: %v", c.ID, err)
		}
	}
	if c.Bridge != "" {
		c.a.Delete("/bridges/" + c.Bridge)
	}
	c.Done = true
	if c.Workspace == "" {
		reason = ""
	}
	if c.CallbackID == "" {
		c.save(reason, "")
		return
	}
	// Commit the child and terminal event together. Retain the original queue ticket.
	child := snapshot{ID: c.CallbackID, Parent: c.ID, Ticket: c.Ticket, Direction: "outbound", Number: c.Number, Target: c.Target, Workspace: c.Workspace}
	ctx := c.s.ctx
	tx, err := c.s.db.Begin(ctx)
	check(err)
	c.persist(tx, "callback_requested", "")
	_, err = tx.Exec(ctx, "INSERT INTO telephony.calls(id,parent_id,ticket,state) VALUES ($1,$2,$3,$4)", child.ID, c.ID, c.Ticket, &child)
	check(err)
	check(tx.Commit(ctx))
	c.s.spawn(child).send(func(next *call) { next.register() })
}
