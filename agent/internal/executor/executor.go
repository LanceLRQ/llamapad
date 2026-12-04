package executor

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/lancelrq/llamapad/agent/internal/config"
	"github.com/lancelrq/llamapad/agent/internal/policy"
)

const (
	maxSteps = 20
	maxChunk = 8192
)

type Job struct {
	ID             string `json:"jobId"`
	Target         string `json:"target"`
	Container      string `json:"container,omitempty"`
	Steps          []Step `json:"steps"`
	TimeoutSec     int    `json:"timeoutSec"`
	MaxOutputBytes int    `json:"maxOutputBytes"`
	ApprovalID     string `json:"approvalId"`
	Authorization  string `json:"authorization"`
}

type Step struct {
	StepIndex int      `json:"stepIndex"`
	Argv      []string `json:"argv,omitempty"`
	Command   string   `json:"command,omitempty"`
}

type Output struct {
	StepIndex int    `json:"stepIndex"`
	Stream    string `json:"stream"`
	Chunk     string `json:"chunk"`
}

type StepResult struct {
	StepIndex  int   `json:"stepIndex"`
	ExitCode   *int  `json:"exitCode"`
	DurationMs int64 `json:"durationMs"`
	Truncated  bool  `json:"truncated"`
}

type Result struct {
	Status    string       `json:"status"`
	Steps     []StepResult `json:"steps"`
	Truncated bool         `json:"truncated"`
	Error     string       `json:"error,omitempty"`
}

var (
	containerName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$`)
	containerID   = regexp.MustCompile(`^[0-9a-f]{64}$`)
	gpuLog        = regexp.MustCompile(`(?i)\b(gpu|nvidia|nvrm|drm|nouveau|amdgpu)\b`)
)

func Failure(code string) Result {
	return Result{Status: "failed", Steps: []StepResult{}, Error: code}
}

func Execute(parent context.Context, job Job, send func(context.Context, Output) error) Result {
	if len(job.Steps) == 0 || len(job.Steps) > maxSteps {
		return Failure("invalid_steps")
	}
	var seen [maxSteps]bool
	for _, step := range job.Steps {
		if step.StepIndex < 0 || step.StepIndex >= maxSteps || seen[step.StepIndex] {
			return Failure("invalid_step_index")
		}
		seen[step.StepIndex] = true
		if code := policy.ValidateStep(job.Target, step.Argv, step.Command); code != "" {
			return Failure(code)
		}
	}
	ctx, cancel := context.WithTimeout(parent, config.Timeout(job.TimeoutSec))
	defer cancel()

	var id string
	if job.Target == "container" {
		if !containerName.MatchString(job.Container) {
			return Failure("invalid_container")
		}
		// The inspected ID survives a container rename without granting access
		// to any replacement that happens to take its name.
		inspect := process(ctx, "docker", "inspect", "--type", "container", "--format",
			`{{.Id}} {{index .Config.Labels "llamapad.managed"}}`, job.Container)
		output, err := inspect.Output()
		var label string
		id, label, _ = strings.Cut(strings.TrimSuffix(string(output), "\n"), " ")
		if ctx.Err() != nil {
			return Result{Status: cancellationStatus(ctx), Steps: []StepResult{}}
		}
		if err != nil || label != "true" || !containerID.MatchString(id) {
			return Failure("container_not_managed")
		}
	}

	budget := outputBudget{remaining: config.OutputLimit(job.MaxOutputBytes), send: send}
	result := Result{Status: "completed", Steps: make([]StepResult, 0, len(job.Steps))}
	for _, step := range job.Steps {
		if ctx.Err() != nil {
			result.Status = cancellationStatus(ctx)
			break
		}
		var argv []string
		if len(step.Argv) > 0 {
			argv = step.Argv
		} else {
			argv = []string{"/bin/sh", "-c", step.Command}
		}
		if id != "" {
			argv = append([]string{"docker", "exec", id}, argv...)
		}
		row := StepResult{StepIndex: step.StepIndex}
		stdout := streamWriter{
			ctx: ctx, budget: &budget, step: &row, stream: "stdout",
			filterGPU: slices.Equal(argv, []string{"dmesg", "--level=err,warn"}),
		}
		stderr := streamWriter{ctx: ctx, budget: &budget, step: &row, stream: "stderr"}
		cmd := process(ctx, argv[0], argv[1:]...)
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		start := time.Now()
		err := cmd.Run()
		flushErr := errors.Join(stdout.flush(), stderr.flush())
		row.DurationMs = time.Since(start).Milliseconds()
		if cmd.ProcessState != nil {
			exitCode := cmd.ProcessState.ExitCode()
			row.ExitCode = &exitCode
		}
		result.Steps = append(result.Steps, row)
		switch {
		case ctx.Err() != nil:
			result.Status = cancellationStatus(ctx)
		case flushErr != nil:
			result.Status, result.Error = "failed", "output_failed"
		case err != nil:
			result.Status, result.Error = "failed", "command_failed"
		}
		if result.Status != "completed" {
			break
		}
	}
	result.Truncated = budget.truncated
	return result
}

func cancellationStatus(ctx context.Context) string {
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return "timed_out"
	}
	return "canceled"
}

func process(ctx context.Context, name string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Dir = "/"
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		err := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		if errors.Is(err, syscall.ESRCH) {
			return os.ErrProcessDone
		}
		return err
	}
	cmd.WaitDelay = 2 * time.Second
	return cmd
}

type outputBudget struct {
	mu        sync.Mutex
	remaining int
	truncated bool
	send      func(context.Context, Output) error
}

type streamWriter struct {
	ctx    context.Context
	budget *outputBudget
	step   *StepResult
	stream string

	partial   []byte
	filterGPU bool
	line      []byte
	overlong  bool
}

func (w *streamWriter) Write(data []byte) (int, error) {
	if !w.filterGPU {
		return len(data), w.writeUTF8(data, false)
	}
	n := len(data)
	for len(data) != 0 {
		line, rest, newline := bytes.Cut(data, []byte{'\n'})
		take := min(maxChunk-len(w.line), len(line))
		w.line = append(w.line, line[:take]...)
		w.overlong = w.overlong || take < len(line)
		if newline {
			if err := w.flushLine(true); err != nil {
				return 0, err
			}
		}
		data = rest
	}
	return n, nil
}

func (w *streamWriter) flush() error {
	if w.filterGPU {
		return w.flushLine(false)
	}
	return w.writeUTF8(nil, true)
}

func (w *streamWriter) flushLine(newline bool) error {
	line := w.line
	w.line = w.line[:0]
	overlong := w.overlong
	w.overlong = false
	if !gpuLog.Match(line) {
		return nil
	}
	if overlong {
		w.budget.mu.Lock()
		w.step.Truncated, w.budget.truncated = true, true
		w.budget.mu.Unlock()
	}
	if newline {
		line = append(line, '\n')
	}
	return w.writeUTF8(line, true)
}

func (w *streamWriter) writeUTF8(data []byte, final bool) error {
	data = append(w.partial, data...)
	end := len(data)
	if !final {
		for i := max(0, end-utf8.UTFMax+1); i < end; i++ {
			if utf8.RuneStart(data[i]) && !utf8.FullRune(data[i:]) {
				end = i
				break
			}
		}
	}
	value := strings.ToValidUTF8(string(data[:end]), "\uFFFD")
	w.partial = append(w.partial[:0], data[end:]...)
	if value == "" {
		return nil
	}

	w.budget.mu.Lock()
	if len(value) > w.budget.remaining {
		value = value[:utf8Boundary(value, w.budget.remaining)]
		w.budget.remaining = 0
		w.budget.truncated, w.step.Truncated = true, true
	} else {
		w.budget.remaining -= len(value)
	}
	w.budget.mu.Unlock()

	for len(value) != 0 {
		n := utf8Boundary(value, maxChunk)
		if err := w.budget.send(w.ctx, Output{StepIndex: w.step.StepIndex, Stream: w.stream, Chunk: value[:n]}); err != nil {
			return err
		}
		value = value[n:]
	}
	return nil
}

func utf8Boundary(value string, limit int) int {
	if len(value) <= limit {
		return len(value)
	}
	for limit > 0 && !utf8.RuneStart(value[limit]) {
		limit--
	}
	return limit
}
