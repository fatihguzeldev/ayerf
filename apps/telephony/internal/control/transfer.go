package control

import (
	"log"
	"slices"
	"time"

	"github.com/google/uuid"
)

func (c *call) transfer(operation, target string) {
	c.TransferID = operation
	c.Human = "human-" + uuid.NewString()
	c.observe(c.Human)
	c.Deadline = time.Now().Add(21 * time.Second)
	c.save("transferring", "")
	c.prompt("transfer")
	if err := c.a.Originate(c.Human, "PJSIP/"+target, "human", c.Number, "20", nil); err != nil {
		log.Printf("call=%s transfer not acknowledged: %v", c.ID, err)
		c.transferFailed("failed")
	}
}

func (c *call) resolveTransfer(outcome string) {
	if c.Outcomes == nil {
		c.Outcomes = make(map[string]string)
	}
	c.Outcomes[c.TransferID] = outcome
	c.TransferID = ""
	c.Deadline = time.Time{}
	switch {
	case c.Closing:
		c.save("", "")
	case outcome == "transferred":
		c.save("transferred", "")
	default:
		c.save("transfer_failed", outcome)
	}
	if c.result != nil {
		c.result <- outcome
		c.result = nil
	}
}

func (c *call) transferFailed(reason string) {
	if c.TransferID == "" {
		return
	}
	c.stopPrompt()
	c.forget(c.Human)
	c.a.Hangup(c.Human)
	c.Human = ""
	c.resolveTransfer(reason)
}

func (c *call) handoff() {
	if c.TransferID == "" || !c.Connected || c.Human == "" {
		return
	}
	c.stopPrompt()
	if err := c.a.Remove(c.Bridge, c.Media); err != nil {
		c.transferFailed("failed")
		return
	}
	err := c.a.Add(c.Bridge, c.Human)
	b, readErr := c.a.Bridge(c.Bridge)
	if err != nil || readErr != nil || !slices.Contains(b.Channels, c.Human) || !slices.Contains(b.Channels, c.Phone) || slices.Contains(b.Channels, c.Media) {
		c.transferFailed("failed")
		if c.a.Add(c.Bridge, c.Media) != nil {
			c.lost()
		}
		return
	}
	c.resolveTransfer("transferred")
	c.release()
}
