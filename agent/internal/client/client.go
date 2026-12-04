package client

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/lancelrq/llamapad/agent/internal/config"
	"github.com/lancelrq/llamapad/agent/internal/executor"
	"github.com/lancelrq/llamapad/agent/internal/policy"
	"github.com/lancelrq/llamapad/agent/internal/probe"
)

const (
	apiPrefix     = "/api/v1/agent"
	helloInterval = 30 * time.Second
	requestLimit  = 10 * time.Second
	maxFrameBytes = 128 << 10
)

var (
	errUnauthorized = errors.New("agent credentials rejected")
	errDisconnected = errors.New("agent disconnected by the panel")
	errJobGone      = errors.New("job is no longer active")
	pairCode        = regexp.MustCompile(`^lpp_[A-Za-z0-9_-]{43}$`)
	protocolID      = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`)
)

func newHTTPClient() *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.ResponseHeaderTimeout = requestLimit
	return &http.Client{
		Transport: transport,
		// Keep pairing codes and credentials on the operator's configured server.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

func Pair(ctx context.Context, server, token, name string, mode config.Mode) (config.Config, error) {
	httpClient := newHTTPClient()
	defer httpClient.CloseIdleConnections()
	return pair(ctx, httpClient, server, token, name, mode)
}

func pair(ctx context.Context, httpClient *http.Client, server, token, name string, mode config.Mode) (config.Config, error) {
	server, err := config.ServerURL(server)
	if err != nil {
		return config.Config{}, err
	}
	if !pairCode.MatchString(token) {
		return config.Config{}, errors.New("invalid pair token")
	}
	if !mode.Valid() {
		return config.Config{}, errors.New("mode must be approval or full_access")
	}
	cfg := config.Config{Server: server, Mode: mode}
	if err := postJSON(ctx, httpClient, cfg, "/register",
		map[string]string{"pairToken": token, "name": name}, &cfg); err != nil {
		return config.Config{}, fmt.Errorf("register agent: %w", err)
	}
	cfg.Server, cfg.Mode = server, mode
	if err := cfg.Validate(); err != nil {
		return config.Config{}, err
	}
	return cfg, nil
}

func Run(ctx context.Context, path, version string) error {
	httpClient := newHTTPClient()
	defer httpClient.CloseIdleConnections()
	delay := time.Second
	for ctx.Err() == nil {
		cfg, err := config.Read(path)
		if err != nil {
			return err
		}
		ready, err := runSession(ctx, httpClient, path, cfg, version)
		switch {
		case ctx.Err() != nil || errors.Is(err, errDisconnected):
			return nil
		case errors.Is(err, errUnauthorized):
			log.Print(err)
			return nil
		}
		if ready {
			delay = time.Second
		}
		log.Printf("agent connection ended (%v), reconnecting in %s", err, delay)
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil
		case <-timer.C:
		}
		delay = min(delay*2, 30*time.Second)
	}
	return nil
}

type frame struct {
	Type         string `json:"type"`
	ConnectionID string `json:"connectionId"`
	executor.Job
}

type activeReader struct {
	io.Reader
	last atomic.Int64
}

func (r *activeReader) Read(buf []byte) (int, error) {
	n, err := r.Reader.Read(buf)
	if n > 0 {
		r.last.Store(time.Now().UnixNano())
	}
	return n, err
}

func runSession(parent context.Context, httpClient *http.Client, path string, cfg config.Config, version string) (ready bool, sessionErr error) {
	ctx, cancel := context.WithCancelCause(parent)
	defer cancel(nil)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, cfg.Server+apiPrefix+"/stream", nil)
	if err != nil {
		return false, err
	}
	req.Header.Set("Authorization", "Bearer "+cfg.Token)
	req.Header.Set("Accept", "text/event-stream")
	res, err := httpClient.Do(req)
	if err != nil {
		return false, err
	}
	defer res.Body.Close()
	if err := checkStatus(res.StatusCode); err != nil {
		return false, err
	}
	contentType, _, _ := mime.ParseMediaType(res.Header.Get("Content-Type"))
	if contentType != "text/event-stream" {
		return false, errors.New("agent stream did not return text/event-stream")
	}

	var wg sync.WaitGroup
	defer func() {
		cancel(nil)
		_ = res.Body.Close()
		wg.Wait()
		if errors.Is(context.Cause(ctx), errDisconnected) {
			sessionErr = errDisconnected
		}
	}()
	frames := make(chan frame)
	activity := &activeReader{Reader: res.Body}
	activity.last.Store(time.Now().UnixNano())
	wg.Add(1)
	go func() {
		defer wg.Done()
		err := readSSE(activity, func(data []byte) error {
			var message frame
			if err := json.Unmarshal(data, &message); err != nil {
				return errors.New("invalid agent SSE event")
			}
			if message.Type == "agent.disconnect" {
				cancel(errDisconnected)
				return errDisconnected
			}
			select {
			case frames <- message:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		})
		cancel(err)
	}()

	ticker := time.NewTicker(helloInterval)
	defer ticker.Stop()
	var connectionID string
	var snapshot probe.Snapshot
	loadMode := func() (config.Mode, error) {
		current, err := config.Read(path)
		if err != nil {
			return "", err
		}
		if current.Server != cfg.Server || current.Token != cfg.Token || current.AgentID != cfg.AgentID {
			return "", errors.New("agent credentials changed")
		}
		return current.Mode, nil
	}
	hello := func() error {
		mode, err := loadMode()
		if err != nil {
			return err
		}
		return postJSON(ctx, httpClient, cfg, "/hello", map[string]any{
			"connectionId": connectionID,
			"hostname":     snapshot.Hostname, "osInfo": snapshot.OSInfo, "version": version,
			"mode": mode, "capabilities": snapshot.Capabilities,
			"policySummary": map[string]any{
				"shellExec": true, "readonlyAutoAllowlisted": true, "hardDeny": true, "managedContainersOnly": true,
				"maxTimeoutSec": int(config.Timeout(300).Seconds()), "maxOutputBytes": config.OutputLimit(0),
			},
			"hardwareOverlay": snapshot.Overlay,
		}, nil)
	}
	type finishedJob struct {
		id  string
		err error
	}
	const maxActiveJobs = 4
	active := map[string]context.CancelFunc{}
	finished := make(chan finishedJob)
	for {
		select {
		case <-ctx.Done():
			return ready, context.Cause(ctx)
		case <-ticker.C:
			if !ready || time.Since(time.Unix(0, activity.last.Load())) > 2*helloInterval {
				return ready, errors.New("agent stream heartbeat timed out")
			}
			if err := hello(); err != nil {
				return ready, err
			}
		case job := <-finished:
			delete(active, job.id)
			if job.err != nil && !errors.Is(job.err, errJobGone) {
				return ready, job.err
			}
		case message := <-frames:
			switch message.Type {
			case "session.ready":
				if ready || !protocolID.MatchString(message.ConnectionID) {
					return ready, errors.New("invalid agent SSE session")
				}
				connectionID = message.ConnectionID
				snapshot = probe.Collect(ctx)
				if err := hello(); err != nil {
					return false, err
				}
				ready = true
			case "probe.hardware":
				if ready {
					snapshot = probe.Collect(ctx)
					if err := hello(); err != nil {
						return ready, err
					}
				}
			case "job.cancel":
				if cancelJob := active[message.ID]; cancelJob != nil {
					cancelJob()
				}
			case "job.exec":
				if !ready || !protocolID.MatchString(message.ID) || active[message.ID] != nil {
					continue
				}
				mode, err := loadMode()
				if err != nil {
					return ready, err
				}
				rejection := checkAuthorization(mode, message.Job)
				if len(active) >= maxActiveJobs {
					rejection = "agent_busy"
				}
				endpoint := "/jobs/" + message.ID
				if rejection != "" {
					err := postJSON(ctx, httpClient, cfg, endpoint+"/complete", executor.Failure(rejection), nil)
					if err != nil && !errors.Is(err, errJobGone) {
						return ready, err
					}
					continue
				}
				jobCtx, cancelJob := context.WithCancel(ctx)
				active[message.ID] = cancelJob
				wg.Add(1)
				go func(job executor.Job) {
					defer wg.Done()
					defer cancelJob()
					result := executor.Execute(jobCtx, job, func(outputCtx context.Context, output executor.Output) error {
						err := postJSON(outputCtx, httpClient, cfg, endpoint+"/output", output, nil)
						if err != nil {
							cancelJob()
						}
						return err
					})
					err := postJSON(ctx, httpClient, cfg, endpoint+"/complete", result, nil)
					select {
					case finished <- finishedJob{id: job.ID, err: err}:
					case <-ctx.Done():
					}
				}(message.Job)
			}
		}
	}
}

func checkAuthorization(mode config.Mode, job executor.Job) string {
	switch job.Authorization {
	case "auto_full_access":
		if mode != config.FullAccess {
			return "mode_changed"
		}
	case "auto_readonly":
		for _, step := range job.Steps {
			if !policy.IsReadOnly(job.Target, step.Argv, step.Command) {
				return "approval_required"
			}
		}
	case "approved", "auto_lease":
	default:
		return "invalid_authorization"
	}
	return ""
}

func readSSE(reader io.Reader, dispatch func([]byte) error) error {
	scanner := bufio.NewScanner(reader)
	scanner.Buffer(make([]byte, 4096), maxFrameBytes)
	var data []byte
	for scanner.Scan() {
		line := scanner.Text()
		if line == "" {
			if len(data) > 0 {
				if err := dispatch(data[:len(data)-1]); err != nil {
					return err
				}
				data = data[:0]
			}
		} else if value, ok := strings.CutPrefix(line, "data:"); ok {
			value = strings.TrimPrefix(value, " ")
			if len(data)+len(value)+1 > maxFrameBytes {
				return errors.New("agent SSE event exceeds the frame limit")
			}
			data = append(data, value...)
			data = append(data, '\n')
		}
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	return io.EOF
}

func postJSON(parent context.Context, client *http.Client, cfg config.Config, endpoint string, input, output any) error {
	ctx, cancel := context.WithTimeout(parent, requestLimit)
	defer cancel()
	data, err := json.Marshal(input)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.Server+apiPrefix+endpoint, bytes.NewReader(data))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if cfg.Token != "" {
		req.Header.Set("Authorization", "Bearer "+cfg.Token)
	}
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if err := checkStatus(res.StatusCode); err != nil {
		return err
	}
	if output == nil {
		_, err := io.Copy(io.Discard, io.LimitReader(res.Body, 4096))
		return err
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, maxFrameBytes+1))
	if err != nil {
		return err
	}
	if len(body) > maxFrameBytes || json.Unmarshal(body, output) != nil {
		return errors.New("invalid agent API response")
	}
	return nil
}

func checkStatus(status int) error {
	switch {
	case status >= 200 && status < 300:
		return nil
	case status == http.StatusUnauthorized:
		return errUnauthorized
	case status == http.StatusNotFound:
		return errJobGone
	default:
		return fmt.Errorf("agent API returned HTTP %d", status)
	}
}
