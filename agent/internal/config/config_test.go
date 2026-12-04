package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestConfigPermissionsAndModeChange(t *testing.T) {
	path := filepath.Join(t.TempDir(), "agent", "config.json")
	original := Config{
		Server: "https://llamapad.example", AgentID: "agent-1",
		Token: "agt_" + strings.Repeat("a", 43), Mode: Approval,
	}
	if err := Write(path, original); err != nil {
		t.Fatal(err)
	}
	stat, err := os.Stat(path)
	if err != nil || stat.Mode().Perm() != 0600 {
		t.Fatalf("config permissions: %v, %v", stat, err)
	}
	if got, err := Read(path); err != nil || got != original {
		t.Fatalf("read config: %+v, %v", got, err)
	}
	original.Mode = FullAccess
	if err := Write(path, original); err != nil {
		t.Fatal(err)
	}
	if got, err := Read(path); err != nil || got != original {
		t.Fatalf("read updated config: %+v, %v", got, err)
	}
	if err := os.Chmod(path, 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := Read(path); err == nil {
		t.Fatal("accepted a config readable by other users")
	}
}

func TestServerURL(t *testing.T) {
	if got, err := ServerURL("https://panel.example/panel/"); err != nil || got != "https://panel.example/panel" {
		t.Fatalf("server URL = %q, %v", got, err)
	}
	for _, input := range []string{"", "file:///tmp/config", "https://u:p@example.com", "http://panel.example/?a=b", "https://"} {
		if _, err := ServerURL(input); err == nil {
			t.Errorf("accepted invalid URL %q", input)
		}
	}
}

func TestJobLimits(t *testing.T) {
	if Timeout(0) != time.Minute || Timeout(301) != 5*time.Minute || Timeout(7) != 7*time.Second {
		t.Fatal("incorrect timeout bounds")
	}
	if OutputLimit(0) != 64<<10 || OutputLimit(128<<10) != 64<<10 || OutputLimit(1000) != 1000 {
		t.Fatal("incorrect output bounds")
	}
}
