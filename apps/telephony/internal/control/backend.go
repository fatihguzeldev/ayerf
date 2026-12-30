package control

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"sync"
	"time"
)

var client = &http.Client{Timeout: 20 * time.Second, Transport: &http.Transport{MaxIdleConnsPerHost: 32}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func (s *Server) request(method, url, key, content string, body io.Reader, out any) error {
	req, err := http.NewRequestWithContext(s.ctx, method, url, body)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+key)
	if body != nil {
		req.Header.Set("Content-Type", content)
	}
	resp, err := client.Do(req)
	if err != nil {
		return errors.New("internal HTTP request failed")
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("internal HTTP %d", resp.StatusCode)
	}
	if out != nil {
		return json.NewDecoder(resp.Body).Decode(out)
	}
	_, err = io.Copy(io.Discard, resp.Body)
	return err
}

func (s *Server) json(method, url, key string, in, out any) error {
	var body io.Reader
	if in != nil {
		data, err := json.Marshal(in)
		if err != nil {
			return err
		}
		body = bytes.NewReader(data)
	}
	return s.request(method, url, key, "application/json", body, out)
}

func (c *call) register() {
	if c.Waiting || c.Status != "" {
		return
	}
	if c.Direction == "inbound" {
		if err := c.a.Action(c.Phone, "ring"); err != nil {
			c.finish("abandoned")
			return
		}
	}
	if c.Direction == "inbound" || c.Parent != "" {
		in := map[string]string{"call_id": c.ID, "number": c.Number, "target": c.Target, "direction": c.Direction}
		if c.Parent != "" {
			in["parent_id"] = c.Parent
		}
		var result struct {
			Workspace string `json:"workspace_id"`
		}
		err := c.s.json("POST", c.s.Backend+"/internal/calls", c.s.Key, in, &result)
		if err != nil || !validID(result.Workspace) || (c.Workspace != "" && result.Workspace != c.Workspace) {
			log.Printf("call=%s registration failed: %v", c.ID, err)
			if c.Parent != "" {
				c.Deadline = time.Now().Add(3 * time.Second)
				return
			}
			c.Workspace = ""
			c.finish("failed")
			return
		}
		c.Workspace = result.Workspace
		c.Deadline = time.Time{} // A successful callback retry waits for capacity without a registration timer.
	}
	c.Waiting = true
	if c.Direction == "inbound" {
		c.Deadline = time.Now().Add(400 * time.Millisecond)
		c.save("ringing", "")
	} else {
		if c.Parent == "" {
			c.Deadline = time.Now().Add(c.s.Queue)
		}
		c.save("requested", "")
	}
	c.s.wake()
}

// Deliver the first outstanding event per call. A failed call cannot block its peers.
func (s *Server) deliver() {
	tick := time.NewTicker(150 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-tick.C:
		}
		s.flush()
	}
}

func (s *Server) flush() {
	rows, err := s.db.Query(s.ctx, `SELECT id::text,call_id::text,payload FROM telephony.events e
 WHERE NOT delivered AND retry<=now() AND NOT EXISTS (
 SELECT FROM telephony.events p WHERE p.call_id=e.call_id AND p.sequence<e.sequence AND NOT p.delivered)
 ORDER BY retry LIMIT 128`)
	if err != nil {
		return
	}
	var wg sync.WaitGroup
	for rows.Next() {
		var id, call string
		var data []byte
		if rows.Scan(&id, &call, &data) != nil {
			continue
		}
		wg.Go(func() {
			err := s.request("POST", s.Backend+"/internal/calls/"+call+"/events", s.Key, "application/json", bytes.NewReader(data), nil)
			if err != nil {
				log.Printf("call=%s event delayed: %v", call, err)
			}
			s.db.Exec(s.ctx, "UPDATE telephony.events SET delivered=$2,retry=now()+interval '3 seconds' WHERE id=$1", id, err == nil)
		})
	}
	rows.Close()
	wg.Wait()
}

func (s *Server) upload() {
	for s.ctx.Err() == nil {
		var id, track string
		err := s.db.QueryRow(s.ctx, `UPDATE telephony.recordings SET retry=now()+interval '30 seconds'
   WHERE (call_id,track)=(SELECT call_id,track FROM telephony.recordings WHERE retry<=now()
    ORDER BY retry LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING call_id::text,track`).Scan(&id, &track)
		if err != nil {
			time.Sleep(500 * time.Millisecond)
			continue
		}
		a := s.ari.Load()
		name := id + "-" + track
		resp, err := a.File(name)
		if err == nil {
			err = s.request("PUT", s.Backend+"/internal/calls/"+id+"/recordings/"+track, s.Key, "audio/wav", resp.Body, nil)
			resp.Body.Close()
		}
		if err != nil {
			log.Printf("call=%s track=%s upload delayed: %v", id, track, err)
			continue
		}
		if _, err = s.db.Exec(s.ctx, "DELETE FROM telephony.recordings WHERE call_id=$1 AND track=$2", id, track); err == nil {
			if err = a.Delete("/recordings/stored/" + name); err != nil {
				log.Printf("call=%s track cleanup failed: %v", id, err)
			}
		}
	}
}
