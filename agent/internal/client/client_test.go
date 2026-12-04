package client

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lancelrq/llamapad/agent/internal/config"
)

type transportFunc func(*http.Request) (*http.Response, error)

func (f transportFunc) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func response(status int, body io.ReadCloser) *http.Response {
	return &http.Response{StatusCode: status, Body: body}
}

func TestParseSSE(t *testing.T) {
	var got []string
	err := readSSE(strings.NewReader(": ping\r\n\r\ndata: {\r\ndata: \"type\":\"job.cancel\"}\r\n\r\n"), func(data []byte) error {
		got = append(got, string(data))
		return nil
	})
	if err != io.EOF || len(got) != 1 || got[0] != "{\n\"type\":\"job.cancel\"}" {
		t.Fatalf("frames=%q, err=%v", got, err)
	}
}

func TestPairUsesSingleUseCredential(t *testing.T) {
	pairToken := "lpp_" + strings.Repeat("a", 43)
	agtToken := "agt_" + strings.Repeat("b", 43)
	httpClient := &http.Client{Transport: transportFunc(func(req *http.Request) (*http.Response, error) {
		var input map[string]string
		if err := json.NewDecoder(req.Body).Decode(&input); err != nil {
			t.Fatal(err)
		}
		if req.Method != "POST" || req.URL.Path != "/api/v1/agent/register" || req.Header.Get("Authorization") != "" ||
			input["pairToken"] != pairToken || input["name"] != "node" {
			t.Errorf("unexpected registration request: %s %s", req.Method, req.URL.Path)
		}
		return response(201, io.NopCloser(strings.NewReader(`{"agentId":"a1","token":"`+agtToken+`"}`))), nil
	})}
	got, err := pair(context.Background(), httpClient, "https://llamapad.example/", pairToken, "node", config.Approval)
	if err != nil || got.AgentID != "a1" || got.Token != agtToken || got.Server != "https://llamapad.example" {
		t.Fatalf("registration failed: %v", err)
	}
}

func TestSessionUsesLocalModeAndDisconnects(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	token := "agt_" + strings.Repeat("b", 43)
	cfg := config.Config{Server: "https://panel.example", Token: token, AgentID: "a1", Mode: config.FullAccess}
	path := filepath.Join(t.TempDir(), "agent.json")
	if err := config.Write(path, cfg); err != nil {
		t.Fatal(err)
	}
	reader, writer := io.Pipe()
	defer writer.Close()
	hello := false
	completed := false
	httpClient := &http.Client{Transport: transportFunc(func(req *http.Request) (*http.Response, error) {
		if req.Header.Get("Authorization") != "Bearer "+token {
			t.Error("missing agent authorization")
		}
		switch req.URL.Path {
		case "/api/v1/agent/stream":
			go io.WriteString(writer, "data: {\"type\":\"session.ready\",\"connectionId\":\"session-1\"}\n\n")
			res := response(200, reader)
			res.Header = http.Header{"Content-Type": []string{"text/event-stream"}}
			return res, nil
		case "/api/v1/agent/hello":
			var body struct {
				Mode         config.Mode `json:"mode"`
				ConnectionID string      `json:"connectionId"`
			}
			if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
				t.Error(err)
			}
			hello = body.Mode == config.FullAccess && body.ConnectionID == "session-1"
			downgraded := cfg
			downgraded.Mode = config.Approval
			if err := config.Write(path, downgraded); err != nil {
				t.Error(err)
			}
			go io.WriteString(writer, "data: {\"type\":\"job.exec\",\"jobId\":\"job-1\",\"authorization\":\"auto_full_access\",\"target\":\"host\",\"steps\":[{\"stepIndex\":0,\"argv\":[\"nproc\"]}]}\n\n")
		case "/api/v1/agent/jobs/job-1/complete":
			var body map[string]any
			if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
				t.Error(err)
			}
			completed = body["error"] == "mode_changed"
			go io.WriteString(writer, "data: {\"type\":\"agent.disconnect\"}\n\n")
		default:
			t.Errorf("unexpected request %s", req.URL.Path)
		}
		return response(200, io.NopCloser(strings.NewReader("{}"))), nil
	})}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ready, err := runSession(ctx, httpClient, path, cfg, "test")
	if !ready || err != errDisconnected || !hello || !completed {
		t.Fatalf("ready=%v hello=%v complete=%v err=%v", ready, hello, completed, err)
	}
}
