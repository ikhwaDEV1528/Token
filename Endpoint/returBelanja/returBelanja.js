import express from 'express';
import { CariNoFakturPembelian, ProsesReturBelanja } from '../../Logic/returBelanja/returBelanja.js';
import { CekRequestAkses } from '../../middleware/Token/cek_request_akses.js';
import { doubleCsrfProtection } from '../../configurasiCrsf.js';
import { BatalReturBelanja } from '../../Logic/returBelanja/returBelanja.js';
import { LIST_PEMBATALAN_RETUR_PEMBELIAN,SUMMARY_PEMBATALAN_RETUR_PEMBELIAN,DETAIL_PEMBATALAN_RETUR_PEMBELIAN } from '../../Logic/returBelanja/LogBatalRetur.js';


const returBelanja = express.Router();



returBelanja.get('/CARI_FAKTUR_BELANJA', CariNoFakturPembelian);
returBelanja.post('/PROSES_RETUR_BELANJA' ,CekRequestAkses , doubleCsrfProtection, ProsesReturBelanja)
returBelanja.post('/BATAL_RETUR_BELANJA/:id', BatalReturBelanja);

returBelanja.get('/list', CekRequestAkses, LIST_PEMBATALAN_RETUR_PEMBELIAN);
returBelanja.get('/summary', CekRequestAkses, SUMMARY_PEMBATALAN_RETUR_PEMBELIAN);
returBelanja.get('/detail/:id', CekRequestAkses, DETAIL_PEMBATALAN_RETUR_PEMBELIAN);


export default returBelanja;