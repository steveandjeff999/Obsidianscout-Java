# Tesseract.js (photo schedule import, #65)

Reads schedule photos in the browser on the Matches page "Import schedule" dialog (js/schedule-import.js).
Nothing is sent to a server for OCR.

- tesseract.min.js, worker.min.js: tesseract.js 7.0.0 (Apache-2.0)
- tesseract-core-*-lstm.wasm.js: tesseract.js-core 7.0.0 (Apache-2.0), the LSTM-only builds; the worker picks
  relaxed SIMD, SIMD or plain depending on the browser
- lang/eng.traineddata.gz: @tesseract.js-data/eng 1.0.0, 4.0.0_best_int model

To update: `npm pack tesseract.js tesseract.js-core @tesseract.js-data/eng`, then copy the same files.
