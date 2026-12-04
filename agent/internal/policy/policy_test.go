package policy

import "testing"

func TestHardDenied(t *testing.T) {
	for _, command := range []string{
		"rm -rf /", "rm -rf /*", "sudo rm --no-preserve-root -fr /tmp/cache",
		"mkfs.ext4 /dev/sda", "dd if=/dev/zero of=/dev/sda", ":(){ :|:& };:",
		"sudo /sbin/reboot", "shutdown -h now", "poweroff", "halt", "init 6",
		"printf x >> /boot/grub.cfg", "printf x >/etc/shadow", "cat test | tee /etc/passwd",
		"printf x >| /boot/grub.cfg", "mkdir /boot/demo",
	} {
		if !HardDenied(command) {
			t.Errorf("missed hard deny for %q", command)
		}
	}
	for _, command := range []string{"cat /etc/passwd", "nvidia-smi -pl 250", "printf x > /tmp/demo", "nproc"} {
		if HardDenied(command) {
			t.Errorf("unexpected hard deny for %q", command)
		}
	}
}

func TestAllowedArgv(t *testing.T) {
	for name, args := range manifest.Presets {
		if !Allows("host", args) || PowerTuning(args) {
			t.Errorf("preset %q left the host read-only allowlist", name)
		}
	}
	for _, test := range []struct {
		target string
		args   []string
		ok     bool
	}{
		{"container", []string{"cat", "/proc/cpuinfo"}, true},
		{"container", []string{"nvidia-smi", "-pl", "300"}, false},
		{"container", []string{"nvidia-smi", "topo", "-m"}, false},
		{"host", []string{"nvidia-smi", "--query-gpu=index,memory.total", "--format=csv,nounits"}, true},
		{"host", []string{"nvidia-smi", "--query-gpu=memory.total", "--gpu-reset"}, false},
		{"host", []string{"nvidia-smi", "-pl", "250"}, true},
		{"host", []string{"nvidia-smi", "-i", "0", "-pl", "250"}, true},
		{"host", []string{"nvidia-smi", "-i", "64", "-pl", "250"}, false},
		{"host", []string{"nvidia-smi", "-pl", "020"}, false},
		{"host", []string{"nvidia-smi", "-pl", "0"}, false},
		{"host", []string{"nvidia-smi", "-pl", "2001"}, false},
		{"host", []string{"nvidia-smi", "-pl", "250", "-pm", "1"}, false},
		{"host", []string{"cat", "/etc/passwd"}, false},
		{"host", []string{"docker", "ps"}, false},
		{"host", []string{"sh", "-c", "printf ok"}, false},
		{"host", []string{"df", "-h", "/"}, false},
	} {
		if got := Allows(test.target, test.args); got != test.ok {
			t.Errorf("Allows(%q, %q) = %v, want %v", test.target, test.args, got, test.ok)
		}
	}
}
