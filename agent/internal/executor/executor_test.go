package executor

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"
)

func stub(t *testing.T, name, body string) {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, name), []byte("#!/bin/sh\n"+body), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
}

func discard(context.Context, Output) error { return nil }

func TestValidateEntireBatchBeforeRunning(t *testing.T) {
	stub(t, "nproc", "printf 'this should not run'")
	got := Execute(context.Background(), Job{
		Target: "host",
		Steps:  []Step{{StepIndex: 0, Argv: []string{"nproc"}}, {StepIndex: 1, Argv: []string{"unknown"}}},
	}, func(context.Context, Output) error {
		t.Error("ran a valid step in a rejected batch")
		return nil
	})
	if got.Status != "failed" || got.Error != "unsupported_command" || len(got.Steps) != 0 {
		t.Fatalf("unexpected result: %+v", got)
	}
}

func TestOutputLimitCoversBothStreamsAndAllSteps(t *testing.T) {
	stub(t, "nproc", "printf 'abcdef'; printf 'ghijkl' >&2")
	var mu sync.Mutex
	var chunks []Output
	got := Execute(context.Background(), Job{
		Target: "host", MaxOutputBytes: 9,
		Steps: []Step{{StepIndex: 2, Argv: []string{"nproc"}}, {StepIndex: 4, Argv: []string{"nproc"}}},
	}, func(_ context.Context, output Output) error {
		mu.Lock()
		defer mu.Unlock()
		chunks = append(chunks, output)
		return nil
	})
	if got.Status != "completed" || !got.Truncated || len(got.Steps) != 2 || !got.Steps[0].Truncated || !got.Steps[1].Truncated {
		t.Fatalf("unexpected result: %+v", got)
	}
	if len(chunks) != 2 || chunks[0].StepIndex != 2 || chunks[1].StepIndex != 2 ||
		chunks[0].Stream == chunks[1].Stream || len(chunks[0].Chunk)+len(chunks[1].Chunk) != 9 {
		t.Fatalf("unexpected output: %+v", chunks)
	}
}

func TestContainerInspectLabelAndExecByID(t *testing.T) {
	id := strings.Repeat("a", 64)
	stub(t, "docker", `
case "$1" in
  inspect) printf '%s %s\n' "$TEST_CONTAINER_ID" "$TEST_CONTAINER_LABEL" ;;
  exec) [ "$2" = "$TEST_CONTAINER_ID" ] && [ "$3" = nproc ] && [ "$#" -eq 3 ] && printf '4\n' ;;
esac
`)
	t.Setenv("TEST_CONTAINER_ID", id)
	job := Job{Target: "container", Container: "llamapad-demo", Steps: []Step{{Argv: []string{"nproc"}}}}
	t.Setenv("TEST_CONTAINER_LABEL", "true ")
	if got := Execute(context.Background(), job, discard); got.Error != "container_not_managed" {
		t.Fatalf("accepted non-exact label: %+v", got)
	}
	t.Setenv("TEST_CONTAINER_LABEL", "true")
	if got := Execute(context.Background(), job, discard); got.Status != "completed" {
		t.Fatalf("managed container failed: %+v", got)
	}
}

func TestCancelReleasesProcessGroupPipes(t *testing.T) {
	stub(t, "nproc", "sleep 30 &\nprintf 'ready'; wait")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var canceledAt time.Time
	got := Execute(ctx, Job{
		Target: "host", TimeoutSec: 3,
		Steps: []Step{{Argv: []string{"nproc"}}},
	}, func(context.Context, Output) error {
		canceledAt = time.Now()
		cancel()
		return nil
	})
	if got.Status != "canceled" || time.Since(canceledAt) >= 1500*time.Millisecond {
		t.Fatalf("cancellation did not promptly reap the process group: %+v, %v", got, time.Since(canceledAt))
	}
}

func TestOutputPreservesUTF8AcrossWritesAndTruncation(t *testing.T) {
	data := strings.Repeat("界", 3000)
	var output strings.Builder
	budget := outputBudget{remaining: len(data) - 1, send: func(_ context.Context, frame Output) error {
		if !utf8.ValidString(frame.Chunk) || len(frame.Chunk) > maxChunk {
			t.Error("invalid or oversized output frame")
		}
		output.WriteString(frame.Chunk)
		return nil
	}}
	step := StepResult{StepIndex: 1}
	writer := streamWriter{ctx: context.Background(), budget: &budget, step: &step, stream: "stdout"}
	for _, part := range []string{data[:1], data[1:]} {
		if _, err := writer.Write([]byte(part)); err != nil {
			t.Fatal(err)
		}
	}
	if output.String() != strings.TrimSuffix(data, "界") || !step.Truncated {
		t.Fatalf("unexpected UTF-8 output size %d, truncated=%v", output.Len(), step.Truncated)
	}
}

func TestShellCommandExecutionAndHardDeny(t *testing.T) {
	var chunks []Output
	got := Execute(context.Background(), Job{
		Target: "host",
		Steps:  []Step{{StepIndex: 0, Command: "printf 'hello-shell' | tr a-z A-Z"}},
	}, func(_ context.Context, output Output) error {
		chunks = append(chunks, output)
		return nil
	})
	if got.Status != "completed" || len(chunks) != 1 || chunks[0].Chunk != "HELLO-SHELL" {
		t.Fatalf("unexpected shell command result: %+v, chunks=%+v", got, chunks)
	}
	denied := Execute(context.Background(), Job{
		Target: "host",
		Steps:  []Step{{StepIndex: 0, Command: "rm -rf /"}},
	}, discard)
	if denied.Status != "failed" || denied.Error != "hard_deny" {
		t.Fatalf("expected hard_deny, got %+v", denied)
	}
}
