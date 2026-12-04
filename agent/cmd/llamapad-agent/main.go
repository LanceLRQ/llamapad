package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"github.com/lancelrq/llamapad/agent/internal/client"
	"github.com/lancelrq/llamapad/agent/internal/config"
	"github.com/lancelrq/llamapad/agent/internal/probe"
)

var version = "dev"

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:]); err != nil && !errors.Is(err, flag.ErrHelp) {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return errors.New("usage: llamapad-agent <pair|run|set-mode|probe|version>")
	}
	flags := flag.NewFlagSet(args[0], flag.ContinueOnError)
	var path, mode, server, pairToken, name string
	switch args[0] {
	case "pair", "run", "set-mode":
		flags.StringVar(&path, "config", config.DefaultPath, "agent config file")
	case "probe", "version":
	default:
		return fmt.Errorf("unknown subcommand: %s", args[0])
	}
	if args[0] == "pair" {
		hostname, _ := os.Hostname()
		flags.StringVar(&server, "server", "", "llamapad server URL")
		flags.StringVar(&pairToken, "pair-token", "", "single-use pairing code")
		flags.StringVar(&mode, "mode", string(config.Approval), "approval or full_access")
		flags.StringVar(&name, "name", hostname, "agent name")
	} else if args[0] == "set-mode" {
		flags.StringVar(&mode, "mode", "", "approval or full_access")
	}
	if err := flags.Parse(args[1:]); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected positional arguments")
	}
	switch args[0] {
	case "pair":
		cfg, err := client.Pair(ctx, server, pairToken, name, config.Mode(mode))
		if err != nil {
			return err
		}
		if err := config.Write(path, cfg); err != nil {
			return err
		}
		fmt.Printf("Paired agent %s, config saved to %s\n", cfg.AgentID, path)
	case "run":
		return client.Run(ctx, path, version)
	case "set-mode":
		cfg, err := config.Read(path)
		if err != nil {
			return err
		}
		cfg.Mode = config.Mode(mode)
		if err := config.Write(path, cfg); err != nil {
			return err
		}
		fmt.Printf("Agent mode set to %s\n", cfg.Mode)
	case "probe":
		encoder := json.NewEncoder(os.Stdout)
		encoder.SetIndent("", "  ")
		return encoder.Encode(probe.Collect(ctx))
	case "version":
		fmt.Println(version)
	}
	return nil
}
