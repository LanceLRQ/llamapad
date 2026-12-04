package policy

import (
	_ "embed"
	"encoding/json"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
)

//go:embed commands.json
var manifestJSON []byte

var manifest = func() (commands struct {
	Presets map[string][]string `json:"presets"`
	Host    [][]string          `json:"host"`
	Both    [][]string          `json:"both"`
}) {
	if err := json.Unmarshal(manifestJSON, &commands); err != nil {
		panic(err)
	}
	return commands
}()

var (
	nvidiaQuery       = regexp.MustCompile(`^--query-(gpu|compute-apps)=[a-zA-Z0-9_.]+(,[a-zA-Z0-9_.]+)*$`)
	nvidiaQueryFormat = regexp.MustCompile(`^--format=csv(,noheader)?(,nounits)?$`)
	continuedLine     = regexp.MustCompile(`\\\r?\n`)
	forkBomb          = regexp.MustCompile(`:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:`)
	writeRedirect     = regexp.MustCompile(`>{1,2}[|&]?[ \t]*([^ \t\r\n;|&()<>]+)`)
	unquote           = strings.NewReplacer("'", "", "\"", "", "\\", "")
)

func protectedPath(candidate string) bool {
	p := path.Clean(candidate)
	return p == "/boot" || strings.HasPrefix(p, "/boot/") || p == "/etc/passwd" || p == "/etc/shadow"
}

// HardDenied identifies destructive patterns for defense in depth. Allows
// independently restricts execution even when lexical analysis is ambiguous.
func HardDenied(command string) bool {
	command = continuedLine.ReplaceAllString(command, "")
	if forkBomb.MatchString(command) {
		return true
	}
	for _, match := range writeRedirect.FindAllStringSubmatch(unquote.Replace(command), -1) {
		if protectedPath(match[1]) {
			return true
		}
	}
	for _, segment := range strings.FieldsFunc(command, func(r rune) bool {
		return strings.ContainsRune("\n;&|()`", r)
	}) {
		segment = unquote.Replace(segment)
		words := strings.FieldsFunc(segment, func(r rune) bool {
			return unicode.IsSpace(r) || r == '<' || r == '>'
		})
		writes := strings.Contains(segment, ">")
		for index, word := range words {
			program := path.Base(word)
			args := words[index+1:]
			if strings.HasPrefix(program, "mkfs") {
				return true
			}
			switch program {
			case "shutdown", "reboot", "poweroff", "halt":
				return true
			case "init":
				if len(args) != 0 && (args[0] == "0" || args[0] == "6") {
					return true
				}
			case "rm":
				for _, arg := range args {
					p := path.Clean(arg)
					if arg == "--no-preserve-root" || p == "/" || p == "/*" || protectedPath(arg) {
						return true
					}
				}
			case "dd":
				for _, arg := range args {
					if dst, ok := strings.CutPrefix(arg, "of="); ok {
						if strings.HasPrefix(path.Clean(dst), "/dev/") || protectedPath(dst) {
							return true
						}
					}
				}
			case "tee", "cp", "mv", "install", "truncate", "touch", "mkdir", "chmod", "chown", "ln":
				writes = true
			case "sed":
				if slices.ContainsFunc(args, func(arg string) bool {
					return strings.HasPrefix(arg, "-i") || strings.HasPrefix(arg, "--in-place")
				}) {
					writes = true
				}
			}
		}
		if writes && slices.ContainsFunc(words, protectedPath) {
			return true
		}
	}
	return false
}

// Allows accepts fixed argv or the bounded NVIDIA query and power-limit shapes.
func Allows(target string, argv []string) bool {
	if (target != "host" && target != "container") || len(argv) == 0 || HardDenied(strings.Join(argv, " ")) {
		return false
	}
	for _, allowed := range manifest.Both {
		if slices.Equal(argv, allowed) {
			return true
		}
	}
	if target != "host" {
		return false
	}
	for _, allowed := range manifest.Host {
		if slices.Equal(argv, allowed) {
			return true
		}
	}
	for _, allowed := range manifest.Presets {
		if slices.Equal(argv, allowed) {
			return true
		}
	}
	return argv[0] == "nvidia-smi" && (PowerTuning(argv) ||
		(len(argv) == 3 && nvidiaQuery.MatchString(argv[1]) && nvidiaQueryFormat.MatchString(argv[2])))
}

func PowerTuning(argv []string) bool {
	return (len(argv) == 3 && argv[0] == "nvidia-smi" && argv[1] == "-pl" && boundedInt(argv[2], 1, 2000)) ||
		(len(argv) == 5 && argv[0] == "nvidia-smi" && argv[1] == "-i" && boundedInt(argv[2], 0, 63) &&
			argv[3] == "-pl" && boundedInt(argv[4], 1, 2000))
}

// IsReadOnly enforces that auto_readonly jobs only run allowlisted non-mutating argv commands.
func IsReadOnly(target string, argv []string, command string) bool {
	return command == "" && Allows(target, argv) && !PowerTuning(argv)
}

// ValidateStep checks either a fixed allowlisted argv step or a non-hard-denied shell command.
func ValidateStep(target string, argv []string, command string) string {
	if target != "host" && target != "container" {
		return "unsupported_command"
	}
	hasArgv := len(argv) > 0
	trimmed := strings.TrimSpace(command)
	hasCommand := trimmed != ""
	if hasArgv == hasCommand {
		return "invalid_steps"
	}
	if hasArgv {
		if !Allows(target, argv) {
			return "unsupported_command"
		}
		return ""
	}
	if strings.ContainsRune(trimmed, 0) {
		return "invalid_steps"
	}
	if HardDenied(trimmed) {
		return "hard_deny"
	}
	return ""
}

func boundedInt(raw string, lower, upper int) bool {
	value, err := strconv.Atoi(raw)
	return err == nil && value >= lower && value <= upper && strconv.Itoa(value) == raw
}
