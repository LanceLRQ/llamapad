package probe

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"
)

type NUMANode struct {
	ID          int   `json:"id"`
	CPUs        []int `json:"cpus"`
	MemoryBytes int64 `json:"memoryBytes,omitempty"`
}

type BlockDevice struct {
	Name        string   `json:"name"`
	SizeBytes   int64    `json:"sizeBytes"`
	Mountpoints []string `json:"mountpoints,omitempty"`
	FSType      string   `json:"fsType,omitempty"`
	Rotational  *bool    `json:"rotational,omitempty"`
}

type PCIe struct {
	Generation    *int `json:"pcieGen,omitempty"`
	MaxGeneration *int `json:"pcieMaxGen,omitempty"`
	Width         *int `json:"pcieWidth,omitempty"`
	MaxWidth      *int `json:"pcieMaxWidth,omitempty"`
}

type Overlay struct {
	NUMANodes    []NUMANode    `json:"numaNodes,omitempty"`
	BlockDevices []BlockDevice `json:"blockDevices,omitempty"`
	GPUNUMA      map[int]*int  `json:"gpuNuma,omitempty"`
	GPUPCIe      map[int]PCIe  `json:"gpuPcie,omitempty"`
}

type Snapshot struct {
	Hostname     string   `json:"hostname"`
	OSInfo       string   `json:"osInfo"`
	Capabilities []string `json:"capabilities"`
	CPU          CPU      `json:"cpu"`
	Memory       Memory   `json:"memory"`
	GPUTopology  string   `json:"gpuTopology,omitempty"`
	Overlay      Overlay  `json:"hardwareOverlay"`
}

type CPU struct {
	ModelName      string `json:"modelName,omitempty"`
	LogicalThreads int    `json:"logicalThreads"`
}

type Memory struct {
	TotalBytes        int64 `json:"totalBytes,omitempty"`
	AvailableBytes    int64 `json:"availableBytes,omitempty"`
	HugePagesTotal    int64 `json:"hugePagesTotal,omitempty"`
	HugePagesFree     int64 `json:"hugePagesFree,omitempty"`
	HugePageSizeBytes int64 `json:"hugePageSizeBytes,omitempty"`
}

func Collect(ctx context.Context) Snapshot {
	hostname, _ := os.Hostname()
	snapshot := Snapshot{
		Hostname: hostname, OSInfo: runtime.GOOS + "/" + runtime.GOARCH,
		CPU: CPU{LogicalThreads: runtime.NumCPU()}, Capabilities: []string{"host"},
	}
	if _, err := exec.LookPath("docker"); err == nil {
		snapshot.Capabilities = append(snapshot.Capabilities, "container")
	}
	switch runtime.GOOS {
	case "linux":
		for _, line := range strings.Split(readText("/proc/cpuinfo"), "\n") {
			key, value, _ := strings.Cut(line, ":")
			switch strings.TrimSpace(key) {
			case "model name", "Hardware", "Processor":
				snapshot.CPU.ModelName = strings.TrimSpace(value)
			}
			if snapshot.CPU.ModelName != "" {
				break
			}
		}
		for _, line := range strings.Split(readText("/proc/meminfo"), "\n") {
			key, value, _ := strings.Cut(line, ":")
			n := firstNumber(value)
			switch key {
			case "MemTotal":
				snapshot.Memory.TotalBytes = n * 1024
			case "MemAvailable":
				snapshot.Memory.AvailableBytes = n * 1024
			case "HugePages_Total":
				snapshot.Memory.HugePagesTotal = n
			case "HugePages_Free":
				snapshot.Memory.HugePagesFree = n
			case "Hugepagesize":
				snapshot.Memory.HugePageSizeBytes = n * 1024
			}
		}
		nodes := readNUMA("/sys/devices/system/node")
		snapshot.Overlay.NUMANodes = nodes[:min(len(nodes), 256)]
		devices := parseBlockDevices(
			run(ctx, "lsblk", "-b", "-J", "-o", "NAME,SIZE,MOUNTPOINT,FSTYPE"), "/sys/block")
		snapshot.Overlay.BlockDevices = devices[:min(len(devices), 256)]
	case "darwin":
		snapshot.CPU.ModelName = strings.TrimSpace(run(ctx, "/usr/sbin/sysctl", "-n", "machdep.cpu.brand_string"))
		snapshot.Memory.TotalBytes = firstNumber(run(ctx, "/usr/sbin/sysctl", "-n", "hw.memsize"))
	}
	if _, err := exec.LookPath("nvidia-smi"); err == nil {
		snapshot.Capabilities = append(snapshot.Capabilities, "gpu_power_limit")
		snapshot.GPUTopology = run(ctx, "nvidia-smi", "topo", "-m")
		snapshot.Overlay.GPUNUMA = parseGPUNUMA(snapshot.GPUTopology)
		snapshot.Overlay.GPUPCIe = parseGPUPCIe(run(ctx, "nvidia-smi",
			"--query-gpu=index,pcie.link.gen.current,pcie.link.gen.max,pcie.link.width.current,pcie.link.width.max",
			"--format=csv,noheader,nounits"))
	}
	return snapshot
}

func readText(path string) string {
	data, _ := os.ReadFile(path)
	return string(data)
}

func firstNumber(raw string) int64 {
	fields := strings.Fields(raw)
	if len(fields) == 0 {
		return 0
	}
	n, _ := strconv.ParseInt(fields[0], 10, 64)
	return n
}

func readNUMA(root string) []NUMANode {
	dirs, _ := filepath.Glob(filepath.Join(root, "node[0-9]*"))
	var nodes []NUMANode
	for _, dir := range dirs {
		id, err := strconv.Atoi(strings.TrimPrefix(filepath.Base(dir), "node"))
		if err != nil || id < 0 {
			continue
		}
		node := NUMANode{ID: id, CPUs: []int{}}
		for _, span := range strings.Split(strings.TrimSpace(readText(filepath.Join(dir, "cpulist"))), ",") {
			start, end, hasEnd := strings.Cut(span, "-")
			first, err := strconv.Atoi(start)
			if err != nil || first < 0 {
				continue
			}
			last := first
			if hasEnd {
				last, err = strconv.Atoi(end)
				if err != nil || last < first || last-first >= 4096 {
					continue
				}
			}
			for cpu := first; cpu <= last && len(node.CPUs) < 4096; cpu++ {
				node.CPUs = append(node.CPUs, cpu)
			}
		}
		for _, line := range strings.Split(readText(filepath.Join(dir, "meminfo")), "\n") {
			if _, n, ok := strings.Cut(line, "MemTotal:"); ok {
				node.MemoryBytes = firstNumber(n) * 1024
				break
			}
		}
		nodes = append(nodes, node)
	}
	slices.SortFunc(nodes, func(a, b NUMANode) int { return a.ID - b.ID })
	return nodes
}

func parseBlockDevices(raw, sysRoot string) []BlockDevice {
	type row struct {
		Name       string          `json:"name"`
		Size       json.RawMessage `json:"size"`
		Mountpoint string          `json:"mountpoint"`
		FSType     string          `json:"fstype"`
		Children   []row           `json:"children"`
	}
	var decoded struct {
		Devices []row `json:"blockdevices"`
	}
	var devices []BlockDevice
	if json.Unmarshal([]byte(raw), &decoded) == nil {
		var appendRows func([]row, *bool)
		appendRows = func(rows []row, media *bool) {
			for _, r := range rows {
				if r.Name == "" || filepath.Base(r.Name) != r.Name || r.Name == "." || r.Name == ".." ||
					strings.HasPrefix(r.Name, "loop") || strings.HasPrefix(r.Name, "ram") || strings.HasPrefix(r.Name, "zram") {
					continue
				}
				size, _ := strconv.ParseInt(strings.Trim(string(r.Size), `"`), 10, 64)
				rotational := blockRotation(sysRoot, r.Name)
				if rotational == nil {
					rotational = media
				}
				dev := BlockDevice{Name: r.Name, SizeBytes: size, FSType: r.FSType, Rotational: rotational}
				if r.Mountpoint != "" {
					dev.Mountpoints = []string{r.Mountpoint}
				}
				devices = append(devices, dev)
				appendRows(r.Children, rotational)
			}
		}
		appendRows(decoded.Devices, nil)
	}
	if len(devices) == 0 {
		entries, _ := os.ReadDir(sysRoot)
		for _, entry := range entries {
			name := entry.Name()
			if strings.HasPrefix(name, "loop") || strings.HasPrefix(name, "ram") || strings.HasPrefix(name, "zram") {
				continue
			}
			sectors := firstNumber(readText(filepath.Join(sysRoot, name, "size")))
			devices = append(devices, BlockDevice{
				Name: name, SizeBytes: sectors * 512, Rotational: blockRotation(sysRoot, name),
			})
		}
	}
	return devices
}

func blockRotation(sysRoot, name string) *bool {
	value := strings.TrimSpace(readText(filepath.Join(sysRoot, name, "queue", "rotational")))
	if value != "0" && value != "1" {
		return nil
	}
	rotational := value == "1"
	return &rotational
}

func parseGPUNUMA(topology string) map[int]*int {
	nodes := map[int]*int{}
	if !strings.Contains(topology, "NUMA Affinity") {
		return nodes
	}
	suffix := 1
	if strings.Contains(topology, "GPU NUMA ID") {
		suffix = 2
	}
	for _, line := range strings.Split(topology, "\n") {
		fields := strings.Fields(line)
		if len(fields) < suffix+3 || !strings.HasPrefix(fields[0], "GPU") {
			continue
		}
		index, err := strconv.Atoi(strings.TrimPrefix(fields[0], "GPU"))
		if err != nil || index < 0 {
			continue
		}
		nodes[index] = nonNegativeInt(fields[len(fields)-suffix])
	}
	return nodes
}

func parseGPUPCIe(raw string) map[int]PCIe {
	gpus := map[int]PCIe{}
	for _, line := range strings.Split(raw, "\n") {
		fields := strings.Split(line, ",")
		if len(fields) != 5 {
			continue
		}
		if index := nonNegativeInt(fields[0]); index != nil {
			gpus[*index] = PCIe{
				Generation: nonNegativeInt(fields[1]), MaxGeneration: nonNegativeInt(fields[2]),
				Width: nonNegativeInt(fields[3]), MaxWidth: nonNegativeInt(fields[4]),
			}
		}
	}
	return gpus
}

func nonNegativeInt(raw string) *int {
	value, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil || value < 0 {
		return nil
	}
	return &value
}

type cappedBuffer struct{ buffer bytes.Buffer }

func (b *cappedBuffer) Write(p []byte) (int, error) {
	const limit = 128 << 10
	_, _ = b.buffer.Write(p[:min(len(p), limit-b.buffer.Len())])
	return len(p), nil
}

func run(parent context.Context, name string, args ...string) string {
	ctx, cancel := context.WithTimeout(parent, 3*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, name, args...)
	command.Dir = "/"
	command.WaitDelay = time.Second
	var output cappedBuffer
	command.Stdout = &output
	if err := command.Run(); err != nil {
		return ""
	}
	return output.buffer.String()
}
