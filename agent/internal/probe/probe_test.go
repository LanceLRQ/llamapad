package probe

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestCollectLocalIdentity(t *testing.T) {
	got := Collect(context.Background())
	if got.Hostname == "" || got.OSInfo == "" || got.CPU.LogicalThreads <= 0 {
		t.Fatalf("incomplete local identity: %+v", got)
	}
}

func TestLinuxNuma(t *testing.T) {
	root := t.TempDir()
	node := filepath.Join(root, "node2")
	if err := os.Mkdir(node, 0700); err != nil {
		t.Fatal(err)
	}
	for name, contents := range map[string]string{"cpulist": "0-2,5\n", "meminfo": "Node 2 MemTotal: 4096 kB\n"} {
		if err := os.WriteFile(filepath.Join(node, name), []byte(contents), 0600); err != nil {
			t.Fatal(err)
		}
	}
	want := []NUMANode{{ID: 2, CPUs: []int{0, 1, 2, 5}, MemoryBytes: 4096 * 1024}}
	if got := readNUMA(root); !reflect.DeepEqual(got, want) {
		t.Fatalf("NUMA nodes: %+v, want %+v", got, want)
	}
}

func TestBlockMedia(t *testing.T) {
	root := t.TempDir()
	queue := filepath.Join(root, "nvme0n1", "queue")
	if err := os.MkdirAll(queue, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(queue, "rotational"), []byte("0\n"), 0600); err != nil {
		t.Fatal(err)
	}
	got := parseBlockDevices(`{"blockdevices":[{"name":"nvme0n1","size":4000,"children":[{"name":"nvme0n1p1","size":"3999","mountpoint":"/models","fstype":"ext4"}]}]}`, root)
	if len(got) != 2 || got[0].Rotational == nil || *got[0].Rotational ||
		got[1].SizeBytes != 3999 || got[1].FSType != "ext4" || !reflect.DeepEqual(got[1].Mountpoints, []string{"/models"}) {
		t.Fatalf("block devices: %+v", got)
	}
}

func TestNvidiaNumaAffinity(t *testing.T) {
	got := parseGPUNUMA("GPU0 GPU1 CPU Affinity NUMA Affinity GPU NUMA ID\nGPU0 X NV2 0-7 0 N/A\nGPU1 NV2 X 8-15 1 N/A\n")
	if len(got) != 2 || got[0] == nil || *got[0] != 0 || got[1] == nil || *got[1] != 1 {
		t.Fatalf("GPU NUMA map: %+v", got)
	}
}

func TestProbeOutputCap(t *testing.T) {
	const size = 129 << 10
	var output cappedBuffer
	n, err := io.Copy(&output, io.LimitReader(strings.NewReader(strings.Repeat("x", size)), size))
	if err != nil || n != size || output.buffer.Len() != 128<<10 {
		t.Fatalf("wrote %d, retained %d, err=%v", n, output.buffer.Len(), err)
	}
}
