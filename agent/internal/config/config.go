package config

import (
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

type Mode string

const (
	Approval   Mode = "approval"
	FullAccess Mode = "full_access"

	DefaultPath = "/etc/llamapad-agent/config.json"
	maxFileSize = 16 << 10
)

type Config struct {
	Server  string `json:"server"`
	AgentID string `json:"agentId"`
	Token   string `json:"token"`
	Mode    Mode   `json:"mode"`
}

var agentToken = regexp.MustCompile(`^agt_[A-Za-z0-9_-]{43}$`)

func ServerURL(server string) (string, error) {
	server = strings.TrimRight(server, "/")
	parsed, err := url.Parse(server)
	if err != nil || parsed.Hostname() == "" || parsed.User != nil ||
		(parsed.Scheme != "https" && parsed.Scheme != "http") || parsed.ForceQuery ||
		parsed.RawQuery != "" || strings.ContainsAny(server, "# \t\r\n") {
		return "", errors.New("server must be an absolute HTTP or HTTPS URL without credentials, query or fragment")
	}
	return server, nil
}

func (m Mode) Valid() bool { return m == Approval || m == FullAccess }

func (cfg *Config) Validate() error {
	server, err := ServerURL(cfg.Server)
	if err != nil {
		return err
	}
	cfg.Server = server
	if !cfg.Mode.Valid() {
		return errors.New("mode must be approval or full_access")
	}
	if cfg.AgentID == "" || len(cfg.AgentID) > 128 || !agentToken.MatchString(cfg.Token) {
		return errors.New("invalid agent credentials")
	}
	return nil
}

func Read(path string) (Config, error) {
	var cfg Config
	file, err := os.Open(path)
	if err != nil {
		return cfg, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return cfg, err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm() != 0600 {
		return cfg, errors.New("agent config must be a regular file with permissions 0600")
	}
	data, err := io.ReadAll(io.LimitReader(file, maxFileSize+1))
	if err != nil {
		return cfg, err
	}
	if len(data) > maxFileSize || json.Unmarshal(data, &cfg) != nil {
		return Config{}, errors.New("invalid agent config JSON")
	}
	if err := cfg.Validate(); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

func Write(path string, cfg Config) error {
	if err := cfg.Validate(); err != nil {
		return err
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	file, err := os.CreateTemp(dir, ".agent-config-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	if err := file.Chmod(0600); err != nil {
		return err
	}
	encoder := json.NewEncoder(file)
	encoder.SetIndent("", "  ")
	if err := encoder.Encode(cfg); err != nil {
		return err
	}
	if err := file.Sync(); err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

func Timeout(seconds int) time.Duration {
	if seconds <= 0 {
		seconds = 60
	}
	return time.Duration(min(seconds, 300)) * time.Second
}

func OutputLimit(bytes int) int {
	const limit = 64 << 10
	if bytes <= 0 {
		return limit
	}
	return min(bytes, limit)
}
