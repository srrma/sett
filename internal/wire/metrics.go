package wire

// One sample of host health, produced by the agent, stored by the server and
// rendered by the UI. A figure that cannot be measured is null or absent and
// its name appears in Unavailable; it is never reported as zero.

type DiskInfo struct {
	Mount      string  `json:"mount"`
	FS         string  `json:"fs"`
	Total      uint64  `json:"total"`
	Used       uint64  `json:"used"`
	Pct        float64 `json:"pct"`
	ReadBps    uint64  `json:"readBps"`
	WriteBps   uint64  `json:"writeBps"`
	Rotational *bool   `json:"rotational,omitempty"`
}

type NetIface struct {
	Name    string  `json:"name"`
	RxBps   float64 `json:"rxBps"`
	TxBps   float64 `json:"txBps"`
	Up      bool    `json:"up"`
	Virtual bool    `json:"virtual"`
}

type ContainerSample struct {
	ID       string  `json:"id"`
	Name     string  `json:"name"`
	CPUPct   float64 `json:"cpuPct"`
	MemUsed  uint64  `json:"memUsed"`
	MemLimit uint64  `json:"memLimit"`
	NetRxBps float64 `json:"netRxBps"`
	NetTxBps float64 `json:"netTxBps"`
}

type CPUInfo struct {
	Pct     float64   `json:"pct"`
	PerCore []float64 `json:"perCore,omitempty"`
	Load1   *float64  `json:"load1,omitempty"`
	Load5   *float64  `json:"load5,omitempty"`
	Load15  *float64  `json:"load15,omitempty"`
	Cores   int       `json:"cores"`
}

type MemInfo struct {
	Used      uint64  `json:"used"`
	Total     uint64  `json:"total"`
	Available uint64  `json:"available"`
	Cached    *uint64 `json:"cached,omitempty"`
	Pct       float64 `json:"pct"`
}

type SwapInfo struct {
	Used  uint64   `json:"used"`
	Total uint64   `json:"total"`
	Pct   *float64 `json:"pct"`
}

type NetInfo struct {
	RxBps      float64    `json:"rxBps"`
	TxBps      float64    `json:"txBps"`
	Interfaces []NetIface `json:"interfaces"`
}

type MetricSample struct {
	TS          int64             `json:"ts"`
	CPU         CPUInfo           `json:"cpu"`
	Mem         MemInfo           `json:"mem"`
	Swap        *SwapInfo         `json:"swap"`
	Disk        []DiskInfo        `json:"disk"`
	Net         NetInfo           `json:"net"`
	UptimeSec   uint64            `json:"uptimeSec"`
	TempC       *float64          `json:"tempC,omitempty"`
	Containers  []ContainerSample `json:"containers,omitempty"`
	Unavailable []string          `json:"unavailable,omitempty"`
}
