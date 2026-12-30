// Package ari speaks the Asterisk REST and event protocols. The controller owns call policy.
package ari

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

type Config struct {
	URL        string `json:"ari_url"`
	User       string `json:"ari_user"`
	Password   string `json:"ari_password"`
	App        string `json:"stasis_app"`
	Connection string `json:"ws_connection_id"`
}

var identifier = regexp.MustCompile(`^[a-zA-Z0-9._-]{1,80}$`)

func (c Config) Valid(allowed string) bool {
	return c.URL == allowed && c.User != "" && c.Password != "" && identifier.MatchString(c.App) && identifier.MatchString(c.Connection)
}

type Client struct{ Config }
type Channel struct {
	ID, State string
	Dialplan  struct {
		AppName string `json:"app_name"`
		AppData string `json:"app_data"`
	}
}
type Bridge struct {
	ID       string
	Channels []string
}
type Event struct {
	Type          string
	Args          []string
	Channel, Peer Channel
	Digit         string
	Cause         int
	DialStatus    string `json:"dialstatus"`
	Playback      struct{ ID string }
}

var httpClient = &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{MaxIdleConnsPerHost: 32}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

type statusCode int

func (c statusCode) Error() string { return fmt.Sprintf("ARI HTTP %d", c) }
func Missing(err error) bool       { return errors.Is(err, statusCode(404)) }

func (c Client) request(method, path string, params url.Values, body io.Reader) (*http.Response, error) {
	req, err := http.NewRequest(method, c.URL+path+"?"+params.Encode(), body)
	if err != nil {
		return nil, err
	}
	req.SetBasicAuth(c.User, c.Password)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return nil, errors.New("ARI transport error")
	}
	if resp.StatusCode/100 != 2 {
		resp.Body.Close()
		return nil, statusCode(resp.StatusCode)
	}
	return resp, nil
}
func (c Client) do(method, path string, params url.Values, body io.Reader, result any) error {
	resp, err := c.request(method, path, params, body)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if result != nil {
		return json.NewDecoder(resp.Body).Decode(result)
	}
	_, err = io.Copy(io.Discard, resp.Body)
	return err
}

func (c Client) Events(ctx context.Context, connected func(bool) bool, dispatch func(Event)) error {
	req, _ := http.NewRequest("GET", c.URL, nil)
	req.SetBasicAuth(c.User, c.Password)
	uri := "ws" + strings.TrimPrefix(c.URL, "http") + "/events?app=" + url.QueryEscape(c.App)
	conn, _, err := dispatchDialer.DialContext(ctx, uri, req.Header)
	if err != nil {
		return errors.New("could not connect ARI events")
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	conn.SetReadLimit(1 << 20)
	finish := make(chan struct{})
	defer close(finish)
	conn.SetPongHandler(func(string) error { return conn.SetReadDeadline(time.Now().Add(30 * time.Second)) })
	conn.SetReadDeadline(time.Now().Add(30 * time.Second))
	go func() {
		tick := time.NewTicker(10 * time.Second)
		defer tick.Stop()
		for {
			select {
			case <-finish:
				return
			case <-tick.C:
				if conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(3*time.Second)) != nil {
					conn.Close()
					return
				}
			}
		}
	}()
	if !connected(true) {
		return errors.New("ARI snapshot unavailable")
	}
	defer connected(false)
	for {
		var event Event
		if err := conn.ReadJSON(&event); err != nil {
			return errors.New("ARI event stream disconnected")
		}
		if event.Type == "ApplicationReplaced" {
			return errors.New("Stasis registration replaced")
		}
		dispatch(event)
	}
}

func (c Client) Snapshot() ([]Channel, []Bridge, error) {
	var channels []Channel
	var bridges []Bridge
	err := c.do("GET", "/channels", nil, nil, &channels)
	if err == nil {
		err = c.do("GET", "/bridges", nil, nil, &bridges)
	}
	return channels, bridges, err
}
func (c Client) Originate(id, endpoint, role, number, timeout string, vars map[string]string) error {
	q := url.Values{"endpoint": {endpoint}, "app": {c.App}, "appArgs": {role}, "timeout": {timeout}, "callerId": {number}, "formats": {"ulaw"}}
	var body io.Reader
	if vars != nil {
		data, _ := json.Marshal(map[string]any{"variables": vars})
		body = bytes.NewReader(data)
	}
	return c.do("POST", "/channels/"+id, q, body, nil)
}

func (c Client) Media(id string, vars map[string]string) error {
	return c.Originate(id, "WebSocket/"+c.Connection+"/c(ulaw)f(json)", "media", vars["NUMBER"], "8", vars)
}
func (c Client) Action(id, action string) error {
	return c.do("POST", "/channels/"+id+"/"+action, nil, nil, nil)
}
func (c Client) Delete(path string) error {
	err := c.do("DELETE", path, nil, nil, nil)
	if Missing(err) {
		return nil
	}
	return err
}
func (c Client) Hangup(id string) error {
	if id == "" {
		return nil
	}
	return c.Delete("/channels/" + id)
}
func (c Client) Play(channel, id, sound string) error {
	return c.do("POST", "/channels/"+channel+"/play/"+id, url.Values{"media": {"sound:ayerf/" + sound}}, nil, nil)
}

func (c Client) CreateBridge(id string) error {
	return c.do("POST", "/bridges/"+id, url.Values{"type": {"mixing,proxy_media"}}, nil, nil)
}
func (c Client) Bridge(id string) (Bridge, error) {
	var b Bridge
	err := c.do("GET", "/bridges/"+id, nil, nil, &b)
	return b, err
}
func (c Client) Add(bridge, channel string) error {
	return c.do("POST", "/bridges/"+bridge+"/addChannel", url.Values{"channel": {channel}}, nil, nil)
}
func (c Client) Remove(bridge, channel string) error {
	return c.do("POST", "/bridges/"+bridge+"/removeChannel", url.Values{"channel": {channel}}, nil, nil)
}

// Snoop the caller in both directions so transfers and replacement workers stay on the same tracks.
func (c Client) Record(caller, name, direction string) error {
	if err := c.do("POST", "/channels/"+caller+"/snoop/"+name, url.Values{"spy": {direction}, "app": {c.App}, "appArgs": {"track"}}, nil, nil); err != nil {
		return err
	}
	var err error
	for i := 0; i < 8; i++ {
		err = c.do("POST", "/channels/"+name+"/record", url.Values{"name": {name}, "format": {"wav"}}, nil, nil)
		if !errors.Is(err, statusCode(409)) && !Missing(err) {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	return err
}
func (c Client) Stop(name string) error {
	err := c.do("POST", "/recordings/live/"+name+"/stop", nil, nil, nil)
	if Missing(err) {
		return nil
	}
	return err
}
func (c Client) File(name string) (*http.Response, error) {
	return c.request("GET", "/recordings/stored/"+name+"/file", nil, nil)
}

var dispatchDialer = websocket.Dialer{Subprotocols: []string{"ari"}, HandshakeTimeout: 5 * time.Second}
