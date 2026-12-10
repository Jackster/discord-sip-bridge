try {
  const o = require('@discordjs/opus');
  const enc = new o.OpusEncoder(48000, 2);
  const pcm = Buffer.alloc(960 * 2 * 2);
  const out = enc.encode(pcm);
  console.log('OPUS_OK encodedBytes=' + out.length);
} catch (e) {
  console.log('OPUS_FAIL: ' + String((e && e.message) || e).split('\n')[0]);
}
try {
  require('@snazzah/davey');
  console.log('DAVEY_OK');
} catch (e) {
  console.log('DAVEY_FAIL: ' + String((e && e.message) || e).split('\n')[0]);
}
try {
  require('@discordjs/voice');
  console.log('VOICE_OK');
} catch (e) {
  console.log('VOICE_FAIL: ' + String((e && e.message) || e).split('\n')[0]);
}
console.log('node ' + process.version + ' platform ' + process.platform + '-' + process.arch);
