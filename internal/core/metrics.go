package core

import (
	"encoding/json"
	"strconv"
	"sync"
	"time"

	"github.com/srrma/hearth/internal/wire"
)

// Points per range, from the metric document: 360, 1440, 2016, 1440.
var RangeSteps = map[wire.MetricRange]int64{
	wire.MetricRange1h: 10, wire.MetricRange24h: 60, wire.MetricRange7d: 300, wire.MetricRange30d: 1800,
}

var RangeMs = map[wire.MetricRange]int64{
	wire.MetricRange1h: 3_600_000, wire.MetricRange24h: 86_400_000,
	wire.MetricRange7d: 604_800_000, wire.MetricRange30d: 2_592_000_000,
}

// StaleAfter: a sample older than this is shown greyed with a timestamp, not
// as current.
const StaleAfter = 30 * time.Second

type MetricsService struct {
	db     DB
	mu     sync.Mutex
	latest map[string]wire.MetricSample
}

func NewMetricsService(db DB) *MetricsService {
	return &MetricsService{db: db, latest: map[string]wire.MetricSample{}}
}

// Record keeps the full sample for the dashboard and the reduced row for
// history.
func (m *MetricsService) Record(hostID string, sample wire.MetricSample) error {
	m.mu.Lock()
	m.latest[hostID] = sample
	m.mu.Unlock()
	return StoreSample(m.db, hostID, sample)
}

func (m *MetricsService) Latest(hostID string) *wire.MetricSample {
	m.mu.Lock()
	defer m.mu.Unlock()
	sample, ok := m.latest[hostID]
	if !ok {
		return nil
	}
	return &sample
}

func (m *MetricsService) IsStale(hostID string, now int64) bool {
	sample := m.Latest(hostID)
	return sample == nil || now-sample.TS > StaleAfter.Milliseconds()
}

func (m *MetricsService) Series(hostID string, r wire.MetricRange, now int64) (wire.MetricSeries, error) {
	return QuerySeries(m.db, hostID, r, now)
}

func diskJSON(disks []wire.DiskInfo) string {
	if disks == nil {
		disks = []wire.DiskInfo{}
	}
	encoded, _ := json.Marshal(disks)
	return string(encoded)
}

func StoreSample(db DB, hostID string, sample wire.MetricSample) error {
	var swapUsed, swapTotal any
	if sample.Swap != nil {
		swapUsed = sample.Swap.Used
		swapTotal = sample.Swap.Total
	}
	var tempC any
	if sample.TempC != nil {
		tempC = *sample.TempC
	}
	_, err := db.Exec(
		`INSERT INTO metric_samples
		 (host_id, ts, cpu_pct, load1, load5, load15, mem_used, mem_total, swap_used, swap_total,
		  net_rx_bps, net_tx_bps, uptime_s, temp_c, disk_json)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT DO NOTHING`,
		hostID, sample.TS, sample.CPU.Pct, nullable(sample.CPU.Load1), nullable(sample.CPU.Load5),
		nullable(sample.CPU.Load15), sample.Mem.Used, sample.Mem.Total, swapUsed, swapTotal,
		int64(sample.Net.RxBps+0.5), int64(sample.Net.TxBps+0.5), sample.UptimeSec, tempC,
		diskJSON(sample.Disk),
	)
	return err
}

func nullable[T any](value *T) any {
	if value == nil {
		return nil
	}
	return *value
}

// QuerySeries downsamples in the database, not the browser: max per metric so
// a spike survives the average, with the last disk reading of each bucket for
// the disk growth chart.
func QuerySeries(db DB, hostID string, r wire.MetricRange, now int64) (wire.MetricSeries, error) {
	step := RangeSteps[r]
	stepMs := step * 1000
	since := now - RangeMs[r]

	rows, err := db.Query(`
		SELECT CAST(ts / ? AS INTEGER) * ? AS bucket,
		       MAX(cpu_pct), MAX(mem_used), MAX(mem_total), MAX(swap_used), MAX(swap_total),
		       MAX(net_rx_bps), MAX(net_tx_bps), MAX(uptime_s), MAX(temp_c)
		FROM metric_samples
		WHERE host_id = ? AND ts >= ?
		GROUP BY bucket
		ORDER BY bucket`, stepMs, stepMs, hostID, since)
	if err != nil {
		return wire.MetricSeries{}, err
	}
	defer rows.Close()

	type point struct {
		bucket                                      int64
		cpu, memUsed, memTotal, swapUsed, swapTotal sqlNullFloat
		netRx, netTx, uptime, temp                  sqlNullFloat
	}
	var points []point
	for rows.Next() {
		var p point
		if err := rows.Scan(&p.bucket, &p.cpu, &p.memUsed, &p.memTotal, &p.swapUsed,
			&p.swapTotal, &p.netRx, &p.netTx, &p.uptime, &p.temp); err != nil {
			return wire.MetricSeries{}, err
		}
		points = append(points, p)
	}
	if err := rows.Err(); err != nil {
		return wire.MetricSeries{}, err
	}

	diskByBucket := map[int64][]wire.DiskPoint{}
	diskRows, err := db.Query(`
		SELECT bucket, disk_json FROM (
		  SELECT CAST(ts / ? AS INTEGER) * ? AS bucket, ts, disk_json,
		         ROW_NUMBER() OVER (PARTITION BY CAST(ts / ? AS INTEGER) ORDER BY ts DESC) AS rn
		  FROM metric_samples
		  WHERE host_id = ? AND ts >= ?
		)
		WHERE rn = 1`, stepMs, stepMs, stepMs, hostID, since)
	if err != nil {
		return wire.MetricSeries{}, err
	}
	defer diskRows.Close()
	for diskRows.Next() {
		var bucket int64
		var raw sqlNullString
		if err := diskRows.Scan(&bucket, &raw); err != nil {
			return wire.MetricSeries{}, err
		}
		diskByBucket[bucket] = parseDiskPoints(raw.value)
	}

	series := wire.MetricSeries{Range: r, Step: step, Points: []wire.MetricPoint{}}
	for _, p := range points {
		point := wire.MetricPoint{
			TS:        p.bucket,
			CPUPct:    p.cpu.ptr(),
			MemUsed:   p.memUsed.uptr(),
			MemTotal:  p.memTotal.uptr(),
			MemPct:    percent(p.memUsed, p.memTotal),
			SwapUsed:  p.swapUsed.uptr(),
			SwapTotal: p.swapTotal.uptr(),
			NetRxBps:  p.netRx.uptr(),
			NetTxBps:  p.netTx.uptr(),
			UptimeSec: p.uptime.uptr(),
			TempC:     p.temp.ptr(),
			Disk:      diskByBucket[p.bucket],
		}
		if point.Disk == nil {
			point.Disk = []wire.DiskPoint{}
		}
		series.Points = append(series.Points, point)
	}
	return series, nil
}

func parseDiskPoints(raw string) []wire.DiskPoint {
	if raw == "" {
		return []wire.DiskPoint{}
	}
	var points []wire.DiskPoint
	if err := json.Unmarshal([]byte(raw), &points); err != nil {
		return []wire.DiskPoint{}
	}
	return points
}

func percent(used, total sqlNullFloat) *float64 {
	if !used.valid || !total.valid || total.value <= 0 {
		return nil
	}
	value := float64(int64(min(100, max(0, used.value/total.value*100))*10)) / 10
	return &value
}

// sqlNullFloat is the nullable number every aggregate column comes back as.
type sqlNullFloat struct {
	value float64
	valid bool
}

func (n *sqlNullFloat) Scan(src any) error {
	switch value := src.(type) {
	case nil:
		n.valid = false
	case float64:
		n.value, n.valid = value, true
	case int64:
		n.value, n.valid = float64(value), true
	case []byte:
		parsed, err := strconv.ParseFloat(string(value), 64)
		if err != nil {
			return err
		}
		n.value, n.valid = parsed, true
	default:
		n.valid = false
	}
	return nil
}

func (n sqlNullFloat) ptr() *float64 {
	if !n.valid {
		return nil
	}
	value := n.value
	return &value
}

func (n sqlNullFloat) uptr() *uint64 {
	if !n.valid {
		return nil
	}
	value := uint64(max(0, n.value))
	return &value
}

type sqlNullString struct {
	value string
	valid bool
}

func (s sqlNullString) ptr() *string {
	if !s.valid {
		return nil
	}
	value := s.value
	return &value
}

func (s *sqlNullString) Scan(src any) error {
	switch value := src.(type) {
	case nil:
		s.valid = false
	case string:
		s.value, s.valid = value, true
	case []byte:
		s.value, s.valid = string(value), true
	}
	return nil
}
