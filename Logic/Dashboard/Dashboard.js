// controllers/DashboardMonitoring.mjs
// Endpoint dashboard monitoring pendapatan & pembelian.
//
// Route (contoh):
//   router.get("/dashboard/monitoring", CekRequestAkses, GET_DASHBOARD_MONITORING);
//
// Query string:
//   ?periode=hari_ini | 7_hari | 30_hari   (default: hari_ini)
//
// Aturan angka (disamakan dengan laporan & omzet sales):
//   - Pendapatan = DPP faktur penjualan (tanpa PPN) dikurangi DPP retur penjualan.
//   - Pembelian  = DPP pembelian (tanpa PPN) dikurangi DPP retur pembelian.
//   - Faktur penjualan dihitung di tanggal_pengiriman, pembelian di tanggal_belanja,
//     retur (penjualan & pembelian) di tanggal_retur.
//
// Index yang disarankan supaya query tetap cepat saat data membesar:
//   ALTER TABLE penjualan_header        ADD INDEX idx_penjualan_tanggal_pengiriman (tanggal_pengiriman);
//   ALTER TABLE pembelian_header        ADD INDEX idx_pembelian_tanggal_belanja (tanggal_belanja);
//   ALTER TABLE retur_header            ADD INDEX idx_retur_tanggal_retur (tanggal_retur);
//   ALTER TABLE retur_pembelian_header  ADD INDEX idx_retur_beli_tanggal_retur (tanggal_retur);

import { db } from "../../db.js"; // <- sesuaikan: harus mysql2/promise pool

const TZ = "Asia/Jakarta";

const PERIODE = {
  hari_ini: { hari: 1, label: "Hari Ini", pembanding: "kemarin" },
  "7_hari": { hari: 7, label: "7 Hari Terakhir", pembanding: "7 hari sebelumnya" },
  "30_hari": { hari: 30, label: "30 Hari Terakhir", pembanding: "30 hari sebelumnya" },
};

// Nominal murni = dpp_total (di luar PPN). Jika dpp_total kosong/0
// (data lama sebelum kolom PPN ada), fallback ke total_harga.
const NOMINAL = "IF(COALESCE(dpp_total, 0) > 0, dpp_total, COALESCE(total_harga, 0))";

// Nominal retur = dpp_total retur (tanpa PPN). Fallback ke total_nominal_retur untuk data lama.
const NOMINAL_RETUR =
  "IF(COALESCE(dpp_total, 0) > 0, dpp_total, COALESCE(total_nominal_retur, 0))";

// Konfigurasi statis (BUKAN input user) sehingga aman dipakai di template SQL.
const SUMBER = {
  penjualan: {
    tabel: "penjualan_header",
    tanggal: "tanggal_pengiriman",
    nominal: NOMINAL,
    dibayar: "COALESCE(pembayaran, 0)",
    sisa: "COALESCE(sisa_piutang, 0)",
    pihak: "kode_pelanggan",
    status: "status",
    urut: "tanggal_pengiriman DESC, no_faktur DESC",
  },
  pembelian: {
    tabel: "pembelian_header",
    tanggal: "tanggal_belanja",
    nominal: NOMINAL,
    dibayar: "COALESCE(dibayar, 0)",
    sisa: "COALESCE(sisa_hutang, 0)",
    pihak: "nama_supplier",
    status: "status_bayar",
    urut: "tanggal_belanja DESC, id DESC",
  },
  // Retur penjualan
  retur: {
    tabel: "retur_header",
    tanggal: "tanggal_retur",
    nominal: NOMINAL_RETUR,
    dibayar: "0",
    sisa: "0",
  },
  // Retur pembelian (ke supplier)
  returBeli: {
    tabel: "retur_pembelian_header",
    tanggal: "tanggal_retur",
    nominal: NOMINAL_RETUR,
    dibayar: "0",
    sisa: "0",
  },
};

/* ----------------------------- Helper tanggal ----------------------------- */

// Tanggal hari ini (YYYY-MM-DD) menurut WIB, tidak tergantung timezone server.
const hariIniWIB = () => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date());

const tambahHari = (ymd, n) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};

/* ------------------------------ Helper angka ------------------------------ */

const angka = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
};

// Penyebut pakai nilai mutlak supaya arah persen tetap benar walau periode
// pembanding bernilai negatif (hari yang isinya hanya retur).
const hitungPerubahan = (sekarang, sebelumnya) => {
  if (sebelumnya === 0) return sekarang === 0 ? 0 : null; // null = tidak ada pembanding
  return Math.round(((sekarang - sebelumnya) / Math.abs(sebelumnya)) * 1000) / 10;
};

/* -------------------------------- Query ----------------------------------- */

const ambilRingkasan = async (cfg, dari, sampai) => {
  const [rows] = await db.query(
    `SELECT
        COUNT(*)                          AS jumlah,
        COALESCE(SUM(${cfg.nominal}), 0)  AS total,
        COALESCE(SUM(${cfg.dibayar}), 0)  AS dibayar,
        COALESCE(SUM(${cfg.sisa}), 0)     AS sisa
       FROM ${cfg.tabel}
      WHERE ${cfg.tanggal} >= ? AND ${cfg.tanggal} < ?`,
    [dari, sampai]
  );
  const r = rows[0] || {};
  return {
    jumlah: angka(r.jumlah),
    total: angka(r.total),
    dibayar: angka(r.dibayar),
    sisa: angka(r.sisa),
  };
};

const ambilHarian = async (cfg, dari, sampai) => {
  const [rows] = await db.query(
    `SELECT
        DATE_FORMAT(${cfg.tanggal}, '%Y-%m-%d') AS hari,
        COUNT(*)                                AS jumlah,
        COALESCE(SUM(${cfg.nominal}), 0)        AS total
       FROM ${cfg.tabel}
      WHERE ${cfg.tanggal} >= ? AND ${cfg.tanggal} < ?
      GROUP BY hari
      ORDER BY hari ASC`,
    [dari, sampai]
  );
  return rows;
};

const ambilTerbaru = async (cfg, dari, sampai, limit = 5) => {
  const [rows] = await db.query(
    `SELECT
        no_faktur,
        DATE_FORMAT(${cfg.tanggal}, '%Y-%m-%d') AS tanggal,
        ${cfg.pihak}                            AS pihak,
        ${cfg.nominal}                          AS total,
        ${cfg.status}                           AS status
       FROM ${cfg.tabel}
      WHERE ${cfg.tanggal} >= ? AND ${cfg.tanggal} < ?
      ORDER BY ${cfg.urut}
      LIMIT ?`,
    [dari, sampai, limit]
  );
  return rows.map((r) => ({
    no_faktur: r.no_faktur,
    tanggal: r.tanggal,
    pihak: r.pihak ?? "-",
    total: angka(r.total),
    status: r.status ?? "-",
  }));
};

/* ------------------------------ Transformasi ------------------------------ */

// Bersih = nominal murni - retur. Dipakai untuk pendapatan (penjualan) dan pembelian.
const bentukRingkasanBersih = (kotorNow, kotorPrev, returNow, returPrev) => {
  const bersih = angka(kotorNow.total - returNow.total);
  const bersihPrev = angka(kotorPrev.total - returPrev.total);
  return {
    jumlah: kotorNow.jumlah,
    total: bersih,
    kotor: kotorNow.total,
    retur: returNow.total,
    jumlah_retur: returNow.jumlah,
    dibayar: kotorNow.dibayar,
    sisa: kotorNow.sisa,
    rata_rata: kotorNow.jumlah > 0 ? angka(kotorNow.total / kotorNow.jumlah) : 0,
    perubahan: {
      jumlah_pct: hitungPerubahan(kotorNow.jumlah, kotorPrev.jumlah),
      total_pct: hitungPerubahan(bersih, bersihPrev),
    },
  };
};

// Isi hari yang tidak ada transaksi dengan 0 supaya grafik tidak bolong.
// Nilai per hari sudah dikurangi retur pada tanggal retur tersebut.
const bentukTren = (mulai, hari, { jual, beli, returJual, returBeli }) => {
  const peta = (baris) => new Map(baris.map((r) => [r.hari, r]));
  const mJual = peta(jual);
  const mBeli = peta(beli);
  const mReturJual = peta(returJual);
  const mReturBeli = peta(returBeli);

  return Array.from({ length: hari }, (_, i) => {
    const tanggal = tambahHari(mulai, i);
    const j = mJual.get(tanggal);
    const b = mBeli.get(tanggal);
    const rj = mReturJual.get(tanggal);
    const rb = mReturBeli.get(tanggal);
    return {
      tanggal,
      penjualan: angka(angka(j?.total) - angka(rj?.total)),
      jumlah_penjualan: angka(j?.jumlah),
      retur: angka(rj?.total),
      pembelian: angka(angka(b?.total) - angka(rb?.total)),
      jumlah_pembelian: angka(b?.jumlah),
      retur_pembelian: angka(rb?.total),
    };
  });
};

/* ------------------------------- Controller ------------------------------- */

export const GET_DASHBOARD_MONITORING = async (req, res) => {
  try {
    const kunci = String(req.query.periode ?? "hari_ini");
    const periode = PERIODE[kunci];

    if (!periode) {
      return res.status(400).json({
        success: false,
        message: "Periode tidak valid. Gunakan: hari_ini, 7_hari, atau 30_hari.",
      });
    }

    const hari = periode.hari;
    const hariIni = hariIniWIB();
    const dari = tambahHari(hariIni, -(hari - 1)); // inklusif
    const sampai = tambahHari(hariIni, 1); // eksklusif
    const dariSebelum = tambahHari(dari, -hari); // periode pembanding
    const sampaiSebelum = dari;

    const { penjualan: jual, pembelian: beli, retur, returBeli } = SUMBER;

    const [
      jualNow,
      jualPrev,
      beliNow,
      beliPrev,
      returNow,
      returPrev,
      returBeliNow,
      returBeliPrev,
      jualHarian,
      beliHarian,
      returHarian,
      returBeliHarian,
      jualTerbaru,
      beliTerbaru,
    ] = await Promise.all([
      ambilRingkasan(jual, dari, sampai),
      ambilRingkasan(jual, dariSebelum, sampaiSebelum),
      ambilRingkasan(beli, dari, sampai),
      ambilRingkasan(beli, dariSebelum, sampaiSebelum),
      ambilRingkasan(retur, dari, sampai),
      ambilRingkasan(retur, dariSebelum, sampaiSebelum),
      ambilRingkasan(returBeli, dari, sampai),
      ambilRingkasan(returBeli, dariSebelum, sampaiSebelum),
      ambilHarian(jual, dari, sampai),
      ambilHarian(beli, dari, sampai),
      ambilHarian(retur, dari, sampai),
      ambilHarian(returBeli, dari, sampai),
      ambilTerbaru(jual, dari, sampai),
      ambilTerbaru(beli, dari, sampai),
    ]);

    const penjualan = bentukRingkasanBersih(jualNow, jualPrev, returNow, returPrev);
    const pembelian = bentukRingkasanBersih(beliNow, beliPrev, returBeliNow, returBeliPrev);

    res.set("Cache-Control", "no-store");
    return res.status(200).json({
      success: true,
      data: {
        periode: {
          kunci,
          label: periode.label,
          pembanding: periode.pembanding,
          hari,
          dari,
          sampai: hariIni,
        },
        penjualan,
        pembelian,
        selisih: angka(penjualan.total - pembelian.total),
        tren: bentukTren(dari, hari, {
          jual: jualHarian,
          beli: beliHarian,
          returJual: returHarian,
          returBeli: returBeliHarian,
        }),
        terbaru: {
          penjualan: jualTerbaru,
          pembelian: beliTerbaru,
        },
      },
    });
  } catch (error) {
    console.error("[GET_DASHBOARD_MONITORING]", error);
    return res.status(500).json({
      success: false,
      message: "Terjadi kesalahan pada server saat memuat dashboard.",
    });
  }
};
