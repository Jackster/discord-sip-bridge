import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  G722Decoder,
  G722Encoder,
  G722_FRAME_BYTES,
  G722_FRAME_SAMPLES,
} from '../src/media/g722';
import { createSipCodec, type AudioCodec } from '../src/media/codec';

// --------------------------------------------------------------- helpers ---

function makeSine(length: number, freq: number, sampleRate: number, amplitude = 12000): Int16Array {
  const out = new Int16Array(length);
  for (let i = 0; i < length; i += 1) {
    out[i] = Math.round(amplitude * Math.sin((2 * Math.PI * freq * i) / sampleRate));
  }
  return out;
}

function rms(samples: Int16Array, from = 0, to = samples.length): number {
  let sum = 0;
  for (let i = from; i < to; i += 1) sum += (samples[i] as number) ** 2;
  return Math.sqrt(sum / Math.max(1, to - from));
}

function maxAbs(samples: Int16Array): number {
  let m = 0;
  for (const v of samples) m = Math.max(m, Math.abs(v));
  return m;
}

/**
 * Best-lag SNR + correlation of `decoded` against `orig` (G.722 QMF group
 * delay is ~22 samples at 16 kHz; Opus has its own lookahead delay, so a
 * lag search is required for any honest SNR figure).
 */
function lagStats(
  orig: Int16Array,
  decoded: Int16Array,
  skip: number,
  window: number,
  maxLag: number,
): { snrDb: number; correlation: number; lag: number } {
  let bestLag = 0;
  let bestErr = Infinity;
  for (let lag = -maxLag; lag <= maxLag; lag += 1) {
    let err = 0;
    for (let i = skip; i < skip + window; i += 1) {
      const d = (orig[i] as number) - (decoded[i + lag] as number);
      err += d * d;
    }
    if (err < bestErr) {
      bestErr = err;
      bestLag = lag;
    }
  }
  let sig = 0;
  let so = 0;
  let sd = 0;
  let sod = 0;
  for (let i = skip; i < skip + window; i += 1) {
    const o = orig[i] as number;
    const d = decoded[i + bestLag] as number;
    sig += o * o;
    so += o * o;
    sd += d * d;
    sod += o * d;
  }
  return {
    snrDb: 10 * Math.log10(sig / bestErr),
    correlation: sod / Math.sqrt(so * sd),
    lag: bestLag,
  };
}

// ---------------------------------------------------------- G.722 helpers ---

/** Chunked encode must equal whole-buffer encode (buffering contract). */
function encodeChunked(samples: Int16Array, chunk: number): Buffer {
  const enc = new G722Encoder();
  const parts: Buffer[] = [];
  for (let off = 0; off < samples.length; off += chunk) {
    parts.push(enc.encode(samples.subarray(off, off + chunk)));
  }
  return Buffer.concat(parts);
}

function decodeChunked(packet: Buffer, chunk: number): Int16Array {
  const dec = new G722Decoder();
  const parts: Int16Array[] = [];
  for (let off = 0; off < packet.length; off += chunk) {
    parts.push(dec.decode(packet.subarray(off, off + chunk)));
  }
  const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// ---------------------------------------------------------------- vectors ---
//
// ITU-T G.191 G.722 conformance corpus, prefix excerpts committed by the
// `oxideav-g722` project (MIT, https://github.com/OxideAV/oxideav-g722,
// tests/data/{inpsp-prefix.pcm,codspw-prefix.g722,outsp1-prefix.pcm} —
// themselves excerpts of the ITU-distributed corpus: 16-bit LE PCM speech
// `inpsp`, its reference 64 kbit/s encoding `codspw` (Mode 1), and the
// reference Mode-1 decoder output `outsp1`). We embed the first 800 octets
// / 1600 samples (leading silence + speech onset, ~50 ms): decoding must be
// done from fresh state, which this excerpt satisfies by starting at octet 0.
// PCM is hex-encoded little-endian bytes. See docs/G722-NOTES.md.

const G722_ITU_INPUT_PCM_HEX = '000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000ffff0000000000000100f5fff2fff6fffafffefffffffefffbfffbfffbfffafff7fff8fffaffffff030001000300010006000a0009000e000b000a0010000f000800040005000200fefffeff01000700070006000600090007000a000a0009000f000a000a000800050005000500050007000500fefffffffafffffffefffcff030003000100ffff05000000feff0600070008000e000e000b0008000b0011001000090005000600090006000100fefffeff0000ffffffff000006000100fdfffcfffafffdfffdff0000050006000600080009000c00070008000c000d000f000e000d000c000b00080008000a0007000700070006000a000a000b000e000800070006000200f9fffafffefffeff09000f000f000b000800090004000a00090004000e0011000c0008000a000a00070006000400ffff02000b000a0008000b000300fbff030009000a00110013000d000d000a000700070007000600040008000a000e00100007000100f8fff6fffdff0300070006000200ffff05000200ffff0400050006000c000d000200ffff0000f8fffdfffffffeff0000fffffcfffafffefffaff01000200ffff000005000a000a000c0009000a0005000900110010000d000a000200ffff05000100ffff0100fefffeffffff0100fcffffff000001000700050007000200020001000100070007000800050007000500feffffff02000500010002000600ffffffff0000f9fffbfffefffcfffffffffffbfff8fffafffafffeff0100feff0000fcfff8fffdff05000000fcff0500050000000000fdfffafffcfff7fffcfffefffdfffdfffcff0100fafff7fff9fff6fffbfffbfff8fff9ffffff0100ffff0300fcfff9fff8fff8fffffff9fff9fffdfff7fff7fff9fff6fffbfffcfffdfffdfffafffcfffcfffdfff9fff7fffafff8fffbfffafff4fff8ff0000feff03000400040007000a000b000500070009000b000b000d000c000b00080009000f000a000900080006000900090009000b0009000100ffff04000200fefffefffdff05000700fdfffdfffdfffcff0300000004000300fdff000000000000fdfffaffffff000002000100010006000000fafffeff0100feffffff04000200fefffffffcfffcfffafffafffafff7fff5fff8fff8fff9fffcfffbff03000600fffffeff0600070009000e00090005000600080004000400050005000500050008000a000700070008000f000f000600060006000500010002000b00090009000500feff02000200ffff07000d00070005000100040007000200050005000200ffff03000100feff0000feff030005000900090004000700fdff02000a0007000800010003000500fefffffff9fffafffefffefffdfffafffdff0000fbfff9fffcfffdff0000fdfffafff8fff9fff9fff8fffefffbfff9fffffffdfffeff0100fefffcfffefffbfffcff00000000feff04000a000400030004000a000a00080009000000040006000a00080007000c0008000e000c000c00090007000f001000130010000d000c0009000c000200030004000400050009000b000400fefffaff0200fefff9ffffff040009000500feff000000000000fcfffdff0a0005000000fffffdfffffff9fff9fffefffcffffff0100fcfffffffefffafffafffafffdff04000200fafffafffafff9fffaff020005000100fdfff7fff9ff0000feffffff0100faff010001000100050008000700feff030008000c000c000b00070002000600090009000b00050006000a0008000c00060005000400feff030007000700050006000a000f000b000800090004000a0009000d000f00090009000100030008000c000c000d000f0007000c000e000a0006000b000400fcff05000a000f000900060006000100ffff050008000200fdfffcfffefffeff000000000000fffffefffdfffbfffdfff9fff8fff7fff6fffffffefff8fffbfffcfffbfff8fff8fff6fffafffdfff8fffcff0100fcffffff0000f9ff04000800fdfffcfffffffffffdff0400040003000a00fffffdff09000900000005000700050011001200120012000f000e000e0013000e000f00150011000e0010000b000f00150010000f000e000f0012000d000f000e000c000e0006000a000d00050008000a00070008000800050007000400050009000900080006000800ffff02000900fefffdff0000fefffefffdfffafff9fff4fff7fff9fff5fff3fff0fff0fff0fff0ffeeffeffff1ffeeffefffeaffeeffeffff0fff5ffedffeefff4ffedffeafff3fff0ffedfff1fff2fff4fffdfffbfff0fff9fffafff9ff0400f9fff5ff0200fdfffcfffffff2fff4ff03000700060005000d000a000c000800ffff07000c000f000b00120013001200170010000d00110016001d001f00160014001a001b001d00180014001900180017001f00180015001900100012001b0014000e0015001800150013000900050006000a00090004000600fcfff3fffbfffbfffafff8fff1fff1fff3fff2fff2ffe9ffeaffedffeaffecffeaffeeffe7ffe1ffe4ffe6ffebffe1ffdaffdaffd8ffd9ffdbffd2ffcfffd2ffd2ffd3ffcdffd0ffd5ffd1ffccffc9ffcbffcaffcaffcbffceffcfffd3ffd8ffd7ffddffdaffdbffdfffd4ffdaffe7ffe4ffe6fff0ffe5ffebfffafff1ffebfff4fff8fff9fffefffdff08000e000d000d0012001c001500210031002e0036003f00460054005f0069006c0077007f007c008d0093009900b000ab00ad00c600c300c800d300ce00d300d100d300d100c600c900be00b800bd00ac00a1009b008c008300760063005400490030001d0019000300f2ffe8ffd1ffc5ffbbffa6ff9aff93ff80ff70ff65ff5bff57ff46ff3eff36ff28ff20ff1aff0bfffcfef1feebfee0fed7fed7fec9fec2fec2feb1fea7fea4fe93fe88fe86fe84fe81fe7efe6afe65fe72fe64fe68fe83fe86fe83fe9efeb2fec0fed4fed9feedfe17ff3aff55ff70ff90ffbdffe1ff020024004d006b009200d4000e013a016a01b101f8014a028f02d2024c03c403ef03e7030b046d04cd04ee04df04df04150536050705c804a104800458042904e603a0034603d5026e020b0296011301a6004200cfff57ffe9fe8dfe37fec4fd64fd32fd13fdebfcacfc7dfc70fc68fc53fc43fc4bfc65fc77fc85fca3fcc2fcddfce8fcf6fc15fd2dfd48fd65fd72fd6dfd60fd54fd5afd58fd3ffd40fd4dfd4afd32fd13fd05fd0ffd17fd08fdf8fc02fd21fd3bfd4efd61fd75fd8efdb0fde4fd2afe5dfe91fec7fefafe4bff98ffcaff070060009600ea0055019901e0012d027f02f602b203890454058e057805d2056a06d706150721074b0700085808f807ab0787074d070c07b90668063e06e70544058a04e103140322026501bc001f00a7ff00ff45feabfddffc39fce9fb8cfb36fb08fb07fb24fb2bfb05fbf4fa19fb68fbb8fbfafb70fc14fdb0fd09fe40fe87fed9fe49ffb6ff01005600bd00eb00f400fc00fd0006010301dd00d000e600cb0076001800d3ff8aff3bffe5fe9cfe8dfe6cfe07feb6fd88fd50fd33fd0afde7fcfffc10fdf7fcdefcd7fccdfcc9fcc6fccbfceffc20fd40fd59fd6cfd62fd56fd61fd84fdaafdc4fdd2fddefdf5fd0afefcfddffdd4fdf0fd37fe6efe96feacfec0fef9fe29ff42ff84ffecff6a0004018c016e020b048705590515043c043c063408760855078007f009390bb90903084008d6094b0ad108da07dc088b09f907ae050b057705d104dc026c01f501a90213018dfe81fdb1fdb1fd92fc35fb4cfb2ffc18fc18fb7bfa97fafcfa06fbb3fae9fadbfbb1fcddfcb9fcd5fc6dfdfbfd0bfe14feb9fec2ff3600d1ff72ffc6ff58005900d5ffc1ff4700860027008eff4eff60ff10ff66fe17fe44fe6afe0dfe66fd07fdf6fcdafc8bfc38fc3bfc70fc68fc35fc05fc06fc3afc4ffc3efc4ffc9afcf9fc2afd24fd2bfd57fd96fdb8fdc0fdfafd60fe96fe9afe91fea1fee8fe12fffffe31ff85ffa3ffbfffc3ffedff450078008e00e800a80195029503d104b2053305b0048805270793089608ce07cb08ec0a530bfb09bb082609870aa00a5009b3087a09a6091c084d06a1058605bf040303e60148020f0243005cfe54fd27fdedfcb2fb92fab7fa1ffbf8fa6cfa97f93df9c1f912fa00fa24faa3fa64fb0efc21fc03fc71fc13fd6ffda8fd35fe01ff84ff70ff1eff57ffe4fff4ffaeff9dffdeff380008005bff0afffbfebdfe5ffefcfdd6fddbfd96fd08fd81fc28fc04fcdbfba1fb8ffb9afb';
const G722_ITU_CODED_HEX = 'fafafafafafafafafafafafafafafafafafafafafafafafafafafafafafafafafafafafafa5eb4b7b7bab7fafad856aef3dcb6dff2f6f9f373b9f79dfbddf2f3f7f7f9b75bfab9f7dbf5baf8fbb977b9739ff3badaf2dcfadf73b8dcf8f5f5faba7af5fafabaf8faf973b87b99fbf5b3fbfafa7bb8dff3dff8f33b99f5efbc7efefe5cb5f5d8faf0fa7ebcf8769c5ef6b6fbdef575dcf5f3fcfcb35c99b87af8f6faf8f89ffa76f5f89ff5bbdf76bb7bf9fbddf9b5df7bb579fbd9f79ff7f9f95dfbbbfbf39fdb77dfbbdf73f79af9df5ff7b973f7b7dff97bb7f9f776fb9df9f7db79f7bbf6ddbbf979dff7bbf9f7779bfbfbf9dff9779fdfb7f772ddb6769af9fb76f7b6fb79bbdbf976f19ff67ab6da7875ba7abafbf9f63b9ff1fbdfdfdd74ddf4f9f7dfdaf75fb6f7fa9ddbf3bb75faf6f89af8b575f5769ff5fadf759ff575b5dbfa7ef5bbfbdf76badefa7ab4fafb5dbbf65bbbf6f0dc5ff69ff8f3ef7ef8fc99fcb6f7f478fedcfabbf1b3fc78fa5cdcb3f2b4f4fc5c58b2fcbaf7f65bfcfcfadefcf8bbf87bb8dcbbbb77fb9f71daf65ff39f78b1fe73f6fcfcfc76bbbb75f6fbfb7bfadfb5f6f6fbdf75ba5fb6b87af9dffb5dfb9bf7fbdddffb39d9bb5fb3d9f4fb5d7398b65fdbebf777fedbb67eb7f6f771f95df5bcf6f4f2bc3a9df9f7dd74f2de5cb9ddfefa7ebadcfe54f8dadef899bad87ed658bedef8b8fc5a5bb57edeb25cf29cf2f973f6aef46ef0f1b3f32eb3f375f3f7baf775f9f979fd9ddefd9b5e5addd55bda98d7d8d6d9d71a98d596ddd417fedd59bcdafbfafdf177f96faff467b728ba76e8ddeb9a73fa7cbe5afa59ddda9dd57ed37ad8dabfdbdf59ffddd55d9ffed895f8da5efcfe9af8f79af57bb738f1f5ab278ef56cba6e56f4fd7abe58bede74da955af9de78587dbcf9f8d372b877dbff7bd7f49bfddb38bb517cbdf6d7fcfb5bf87dda9ff4df7cd9dcf1bc7cb8b52ab420925f6591699135ba1bf2d1f2d330db5cfa5bf3d779fd79f7db7ade78b9def8dd7ada1edffcb6dadfde7d7edff7dffabcfe5f7bf6de3ebbfdfcfab477ec65b6cd2a9f32b3d3f1da76921cda3ef9d2fddafb7b5afbfd79f65f7bfc73985ebcfffb18db99';
const G722_ITU_OUTPUT_PCM_HEX = '0000ffffffff00000000ffff00000000ffffffff000001000200020001000100020001000100020002000100020002000200020002000200020002000200020002000200020002000200020002000200020002000200020002000200020002000200020002000200020002000200020002000200020002000200020002000200020002000200020002000200020002000200020001000200020001000100020001000100020003000100fafffeff00000200fdff0000fbff0400fcff00000200fefffeff030001000000fcfff5ffeefff4fffcfffafffefffffff5fff8fffbfff8fff5fff8fff7ff000001000500feff020000000c0006000e0009000a000b000e000a00000006000300fafffdffffff08000500090005000a0008000c0008000d001100080009000600000007000300050008000400fafffbfff7ff0000f9fffbff03000100000000000800fcffffff05000b0008000b000f00090002000b001300130001000500020007000900fafffdfffcfffdfffefffcfffeff08000400f8fffafff9fff8fffffffeff050003000900040008000d00020007000d000800120009000f0005000c000900050009000800030007000700090006000a000d00060007000a00fdfff9fffaff0000fdff080010000e000c000800050005000800050005000c0012000800060008000500090002000100fdff010009000d0004000e00fffff9ff020009000a001000170006000e000a000300060009000400000008000b00080011000700fdfff8fff3fffdff0400080008000000feff01000000fdff02000600030010000b00fefffaff0300f3ff0000fffffeff0100fffffafff7fffcfff8fffeff0200fbff0000ffff0d0006000f0006000a00ffff0b00110010000b000600fdfffaff0a00fffffcff0100fcff0200fcff0200fbfffaff00000000050005000600fcff0200000001000b0002000a00010007000100fbfffcff03000600ffff01000300f9ff01000400f7fff9ff0100fdfffffffefffefff5fff8fff6ff03000500fcfffcfffdfff4ffffff0700fcfffdff050003000100fafffbfff7fffafff7fff4fffbfffdfffcfff8ff0100f7fff5fff8fff6fffcfffafff9fff9ff0000feff02000000f7fff5fff9fff5fffdfff4fff9fffcfff7fff5fff4fff6fffefffbfffefffbfff8fffdfffdfffcfff4fff1fffafff2fffbfffdfff2fff8ff0300fcff020006000300020008000c00080004000c000b000a000e000d000d00070006000f0009000a000700020006000e000c00090004000100ffff050000000100fefffdff03000600f7fffbfffdfffdff0100030003000400fbfffefffaff0300fdfff8fffdffffffffff0100feff0300fffff7ff000001000100fdff03000200fbfffdfffafffefff7fffafff9fff2fff0fff5fff6fff8fff7fffcff02000600f8fffeff0300050006000d000700030006000b0003000800ffff080002000700080005000b000900060014000e00060003000100050002000100090008000d000000f9ff05000300faff09000c0007000300000000000a00fcff070004000000faff05000200faffffff0500ffff090008000a00feff0c000000f6ff0d00090007000100feff0200fcfffbfff4fff7fffffffffff8fff7fffeff0100fcfffafffdfffefffcfffdfff3fffbfff8fffcfff3fffafffafff8fffcff0200f9fffffffbfff6fff9fffafff8ff01000100fdff05000900feff050001000d00080008000300fdff010005000c00040005000c0008000b000a000f000a0001000a00130010000d0007000b0006000b000200fbff03000500ffff09000d000100fafffbfffdfffdfff6ff0000feff09000500fcff04000100fbfffbfffdff08000600fafffffffafffcfffbfff2ff00000000fdfffefffefffffffdfff3fff8fffbfff9ff05000300f2fffbfffcfff6fff9ff010001000300fbfff6fff3fffffff9ff0100fffff2ff0000ffffffff030009000700feff0300070010000800080007000200020009000d00080005000300090005000d00070003000300fbff0500010007000700050008000f000d0007000900050007000d0009000d0006000a00fdff050007000c000a0010000c0009000f000d000900030009000100f7ff010008000d0007000700060001000100030004000400f7fffcfffcfffefffdfffeff0000fffff9fffbfff6fffefff5fffbfff8fff6fffdfffdfff5fffdfffdfff9fff6fff8fff6fff9ff0100f7fffdff0200fdfffdfffffff3ff09000500fbfff8ffffff0200f8ff0500000005000600fcfffaff08000900fdff050006000200130012000e0010000e000b000f000d000f000d00160012000c0016000a000a0017000e0012000e00110010000f000c0010000a000f00ffff0a00070005000900090005000e000600070001000400010008000a00050000000600ffff01000c00fafff8ff0300fcfffffff7fff8fff8fff7fff3fff7fff1fff7fff0ffe9ffeefff0ffeefff1ffebffedffe7ffebffecfff0ffeefff7ffe7ffebfff5ffedffe3fff3ffeefff2ffe8fff2fff3fffcfffbfff3fff2fffbfff5ff0800f5ffefff0200f8fffafffdffe9fff5ffffff0b00060005000a000d000b000600fcff06000d000a000800140010000f00140011000d00100016001f001c0017000e001c0015001e001900120014001a0015001e00160017001c0011000e0020001700050018001500160014000900030003000a00070008000100f9ffeefffcfffefff6fff5fff3ffe9fff3fff3fff0ffe4ffeaffeeffe7ffe8ffe8ffecffe8ffdbffe3ffe4ffeeffdeffddffd3ffdaffd9ffddffceffcbffd6ffd0ffd2ffccffcfffd4ffceffc9ffc3ffc7ffccffc6ffc9ffceffcaffd7ffd9ffd8ffdbffdaffd6ffdbffd0ffdcffe6ffe5ffe5ffefffe0ffedfff8fff0ffe5fff6fff3fffbff0100f4ff06000f000c0009001200190014001f0032002b003a003f00410055005d006b006a0077007e0079008b0097009200b500b000a800c300c900c400d500cf00d500cd00d700d400be00c800be00b900be00ac00a00098008d007f0075006100540043002d001c001600fffff2ffe8ffc9ffc2ffbfffa0ff9bff8fff80ff6bff63ff55ff5aff43ff3eff30ff27ff1eff16ff03fffbfef0fee7fedefed7fed5fecafeb9fec0feb4fea4fe9efe96fe8afe7dfe83fe7ffe78fe6cfe5dfe74fe5ffe64fe7ffe88fe7bfe9efeb5fec1fecbfedffeeafe18ff37ff55ff6dff8effbdffdeff0300230047006d009200d4000c013a016701b501fb0152028402e0024603cb03ec03e5030d047104d104fa04d304e104160539050905bc049e04850452042304e8039f034d03ce026a02080292011c019f003e00caff5dffe3fe83fe38fec2fd63fd34fd0ffdeafca4fc78fc67fc68fc50fc40fc44fc5dfc77fc85fc9dfcc3fcd8fce6fceffc12fd28fd45fd5ffd71fd65fd5bfd4ffd57fd4ffd44fd39fd48fd42fd31fd12fd00fd0ffd1afd09fdf7fc01fd20fd36fd4efd5dfd71fd8efdaefde1fd2afe5cfe92fec3fefffe4dff97ffcaff08005b00a200e40059019901e7012c028302f602b20383045d0588058105d1056606db061b0726074b07fa075808f707b4078c074c070007bf066b063a06e90548058404e103110318026401b7002b00a4fffefe3bfeaefdd3fc36fcddfb95fb35fb02fb08fb1ffb33fbfdfaf6fa17fb6bfbacfbfcfb6cfc15fdabfd0cfe3cfe7efed7fe4effb8fffbff5900b900e800f100f400010102010001de00d600e200c80072001400ceff88ff32ffe2fe96fe94fe73fe05feb0fd8efd53fd31fd0cfde7fcfbfc1afdf3fcd5fcd9fcccfcc8fcc6fccefceffc1efd42fd56fd6efd57fd50fd62fd7ffdaafdcafdcafddbfdf2fd0efef9fde2fdd2fdeffd32fe6bfe96fea9fec0fef8fe24ff40ff83ffe1ff7000030175017602070455053f0540043b041d062c086b0840078b072f0a400ba009e5075208e109640ae208b5070d098a09c107a305e9048e05e504bc029201fd01e4021601a7fe84fdb4fdb2fdb3fc41fb56fb18fc28fc0efb77faa5fa14fbfdfab9faedfae8fbbffce6fcc4fce9fc81fd12fe08fe27fec6feb3ff3700c2ff74ffbeff57005300cfffb4ff4000850018007fff42ff61ff07ff6cfe19fe3efe75fe09fe5bfdfdfcf7fcd5fc87fc3efc41fc64fc63fc33fc09fc0cfc37fc4ffc38fc52fc9dfcfbfc30fd29fd30fd5dfd8cfdb4fdbcfd01fe63fe9afe93fe8dfe93feeafe08ff03ff32ff84ffa0ffb6ffc3ffecff480074008a00ee00aa019502a203ec04c305370580046c0568079e084c080308e808c80a740bf609ae0819097c0a9a0a4909b3089209a6091a082b06840596059004fc02e2014b02070261005dfe44fd27fde4fc9efb98faadfa1cfbf1fa65fa97f94ef9bcf9fef9f8f929fa96fa64fb01fc2efc03fc73fc09fd70fdaafd3efefffe80ff5eff20ff52ffd9ffffff';

function pcmFromHex(hex: string): Int16Array {
  const bytes = Buffer.from(hex, 'hex');
  const out = new Int16Array(bytes.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = bytes.readInt16LE(i * 2);
  return out;
}

// ------------------------------------------------------------------- G.722 --

test('g722: bit-exact against ITU G.191 conformance vectors (encode + decode)', () => {
  const input = pcmFromHex(G722_ITU_INPUT_PCM_HEX);
  const codedRef = Buffer.from(G722_ITU_CODED_HEX, 'hex');
  const outputRef = pcmFromHex(G722_ITU_OUTPUT_PCM_HEX);
  assert.equal(input.length, 1600);
  assert.equal(codedRef.length, 800);
  assert.equal(outputRef.length, 1600);

  const enc = new G722Encoder();
  const coded = enc.encode(input);
  assert.equal(coded.length, 800);
  assert.ok(coded.equals(codedRef), 'encoder output must match reference octets bit-exactly');

  const dec = new G722Decoder();
  const decoded = dec.decode(codedRef);
  assert.equal(decoded.length, 1600);
  assert.deepEqual([...decoded], [...outputRef]);

  // Chained: encode -> decode lands on the reference decoded PCM exactly.
  const dec2 = new G722Decoder();
  assert.deepEqual([...dec2.decode(coded)], [...outputRef]);
});

test('g722: sine sweep roundtrip SNR (lag-compensated)', (t) => {
  const cases: { freq: number; minDb: number }[] = [
    { freq: 300, minDb: 20 },
    { freq: 1000, minDb: 20 },
    { freq: 3000, minDb: 20 },
    { freq: 6000, minDb: 10 }, // reported; upper-band roll-off region
  ];
  for (const { freq, minDb } of cases) {
    const x = makeSine(16000, freq, 16000);
    const enc = new G722Encoder();
    const dec = new G722Decoder();
    const coded = enc.encode(x);
    assert.equal(coded.length, 8000);
    const back = dec.decode(coded);
    assert.equal(back.length, x.length);
    const stats = lagStats(x, back, 3200, 11200, 64);
    t.diagnostic(
      `G722 ${freq} Hz: SNR=${stats.snrDb.toFixed(2)} dB corr=${stats.correlation.toFixed(4)} lag=${stats.lag}`,
    );
    assert.ok(stats.snrDb >= minDb, `${freq} Hz SNR ${stats.snrDb.toFixed(2)} dB < ${minDb} dB`);
    assert.ok(stats.correlation > 0.9, `${freq} Hz correlation ${stats.correlation}`);
    // Level must be preserved: decoded RMS within 3 dB of the input RMS.
    const ratioDb = 20 * Math.log10(rms(back, 3200) / rms(x, 3200));
    assert.ok(Math.abs(ratioDb) < 3, `${freq} Hz level error ${ratioDb.toFixed(2)} dB`);
  }
});

test('g722: silence in -> near-silence out (predictor hunting, no exact zero code)', () => {
  const enc = new G722Encoder();
  const dec = new G722Decoder();
  const coded = enc.encode(new Int16Array(3200));
  assert.equal(coded.length, 1600);
  // Steady-state silence codeword is 0xFA (ihigh=3, ilow=62); the encoder
  // starts there and then hunts in a small neighbourhood as the predictor
  // state drifts — but never leaves the top-bits silence region.
  assert.equal(coded[0], 0xfa);
  const back = dec.decode(coded);
  assert.equal(back.length, 3200);
  assert.ok(maxAbs(back) <= 8, `silence decoded max abs ${maxAbs(back)} (expected <= 8 LSB)`);
  assert.ok(rms(back, 1600) < 4, `silence decoded RMS (2nd half) ${rms(back, 1600)}`);
});

test('g722: 10 s continuous stream level stability (no blow-up/drift)', (t) => {
  const x = makeSine(160000, 440, 16000);
  const enc = new G722Encoder();
  const dec = new G722Decoder();
  const back = dec.decode(enc.encode(x));
  assert.equal(back.length, x.length);
  const first = rms(back, 16000, 32000); // second 1
  const last = rms(back, 144000, 160000); // last second
  const driftDb = 20 * Math.log10(last / first);
  t.diagnostic(`G722 10s: first=${first.toFixed(1)} last=${last.toFixed(1)} drift=${driftDb.toFixed(2)} dB`);
  assert.ok(Math.abs(driftDb) < 3, `level drift ${driftDb.toFixed(2)} dB`);
  assert.ok(maxAbs(back) <= 32767); // trivially true for Int16; guards NaN-ish blow-up via rms below
  assert.ok(last > 1000, `last-second RMS collapsed: ${last}`);
});

test('g722: reset() reproducibility for encoder and decoder', () => {
  const x = makeSine(3200, 1000, 16000);
  const enc = new G722Encoder();
  const first = enc.encode(x);
  enc.encode(makeSine(3200, 3000, 16000)); // pollute state
  enc.reset();
  assert.equal(enc.bufferedSamples, 0);
  const second = enc.encode(x);
  assert.ok(second.equals(first));

  const dec = new G722Decoder();
  const back1 = dec.decode(first);
  dec.decode(first);
  dec.reset();
  assert.equal(dec.bufferedBytes, 0);
  const back2 = dec.decode(first);
  assert.deepEqual([...back2], [...back1]);
});

test('g722: partial-frame buffering behaviour (encoder, decoder, flush)', () => {
  const x = makeSine(960, 1000, 16000);
  const enc = new G722Encoder();
  assert.equal(enc.encode(x.subarray(0, 160)).length, 0);
  assert.equal(enc.bufferedSamples, 160);
  assert.equal(enc.encode(x.subarray(160, 320)).length, G722_FRAME_BYTES);
  assert.equal(enc.bufferedSamples, 0);
  assert.equal(enc.encode(x.subarray(320, 420)).length, 0); // 100 samples held
  assert.equal(enc.bufferedSamples, 100);
  const flushed = enc.flush();
  assert.equal(flushed.length, G722_FRAME_BYTES);
  assert.equal(enc.bufferedSamples, 0);
  assert.equal(enc.flush().length, 0);

  // Chunked feeding equals whole-buffer feeding, both directions.
  assert.ok(encodeChunked(x, 100).equals(new G722Encoder().encode(x)));
  const whole = new G722Encoder().encode(x);
  assert.deepEqual([...decodeChunked(whole, 37)], [...new G722Decoder().decode(whole)]);

  const dec = new G722Decoder();
  assert.equal(dec.decode(whole.subarray(0, 80)).length, 0);
  assert.equal(dec.bufferedBytes, 80);
  assert.equal(dec.decode(whole.subarray(80, 160)).length, G722_FRAME_SAMPLES);
  assert.equal(dec.bufferedBytes, 0);
  assert.equal(dec.decode(Buffer.alloc(0)).length, 0); // empty: no throw, no output
});

test('g722: interop sanity — roundtrip correlation > 0.9 (mixed tones)', () => {
  // Two-tone signal exercises both sub-bands simultaneously.
  const n = 16000;
  const x = new Int16Array(n);
  for (let i = 0; i < n; i += 1) {
    x[i] = Math.round(
      8000 * Math.sin((2 * Math.PI * 300 * i) / 16000) +
        6000 * Math.sin((2 * Math.PI * 2500 * i) / 16000),
    );
  }
  const enc = new G722Encoder();
  const dec = new G722Decoder();
  const back = dec.decode(enc.encode(x));
  const stats = lagStats(x, back, 3200, 11200, 64);
  assert.ok(stats.correlation > 0.9, `correlation ${stats.correlation}`);
  assert.ok(stats.snrDb >= 20, `SNR ${stats.snrDb.toFixed(2)} dB`);
});

// ------------------------------------------------------------ codec factory --

test('codec factory: metadata (rates, clocks, channels, payload types)', async () => {
  const pcma = await createSipCodec('PCMA', 8);
  assert.equal(pcma.name, 'PCMA');
  assert.equal(pcma.sampleRate, 8000);
  assert.equal(pcma.rtpClockRate, 8000);
  assert.equal(pcma.channels, 1);
  assert.equal(pcma.payloadType, 8);
  assert.equal(pcma.frameMs, 20);

  const pcmu = await createSipCodec('PCMU', 0);
  assert.equal(pcmu.sampleRate, 8000);
  assert.equal(pcmu.rtpClockRate, 8000);
  assert.equal(pcmu.payloadType, 0);

  const g722 = await createSipCodec('G722', 9);
  assert.equal(g722.sampleRate, 16000);
  assert.equal(g722.rtpClockRate, 8000);
  assert.equal(g722.channels, 1);
  assert.equal(g722.payloadType, 9);

  const opus = await createSipCodec('OPUS', 96);
  assert.equal(opus.sampleRate, 48000);
  assert.equal(opus.rtpClockRate, 48000);
  assert.equal(opus.channels, 2); // default wire channels
  assert.equal(opus.payloadType, 96);

  const opusMono = await createSipCodec('OPUS', 97, { opusChannels: 1 });
  assert.equal(opusMono.channels, 1);
  assert.equal(opusMono.payloadType, 97);

  for (const c of [pcma, pcmu, g722, opus, opusMono]) c.dispose();
});

test('codec factory: G.711 roundtrip tones (PCMA + PCMU)', async () => {
  for (const name of ['PCMA', 'PCMU'] as const) {
    const codec = await createSipCodec(name, name === 'PCMA' ? 8 : 0);
    const x = makeSine(1600, 440, 8000); // 10 frames
    const packets: Buffer[] = [];
    for (let off = 0; off < x.length; off += 160) packets.push(...codec.encode(x.subarray(off, off + 160)));
    assert.equal(packets.length, 10);
    assert.ok(packets.every((p) => p.length === 160));
    const back = new Int16Array(1600);
    packets.forEach((p, i) => back.set(codec.decode(p), i * 160));
    const stats = lagStats(x, back, 160, 1280, 4);
    assert.ok(stats.correlation > 0.9, `${name} correlation ${stats.correlation}`);
    assert.ok(stats.snrDb >= 15, `${name} SNR ${stats.snrDb.toFixed(2)} dB`);
    codec.dispose();
  }
});

test('codec factory: G722 roundtrip via factory', async () => {
  const codec = await createSipCodec('G722', 9);
  const x = makeSine(3200, 1000, 16000);
  const packets: Buffer[] = [];
  for (let off = 0; off < x.length; off += 320) packets.push(...codec.encode(x.subarray(off, off + 320)));
  assert.equal(packets.length, 10);
  assert.ok(packets.every((p) => p.length === 160));
  const back = new Int16Array(3200);
  packets.forEach((p, i) => back.set(codec.decode(p), i * 320));
  const stats = lagStats(x, back, 640, 2240, 64);
  assert.ok(stats.snrDb >= 20, `SNR ${stats.snrDb.toFixed(2)} dB`);
  codec.dispose();
});

test('codec factory: OPUS roundtrip (stereo wire default + mono option)', async (t) => {
  for (const opts of [undefined, { opusChannels: 1 as const }]) {
    const codec = await createSipCodec('OPUS', 96, opts);
    const x = makeSine(4800, 1000, 48000); // 5 frames
    const packets: Buffer[] = [];
    for (let off = 0; off < x.length; off += 960) packets.push(...codec.encode(x.subarray(off, off + 960)));
    assert.equal(packets.length, 5);
    assert.ok(packets.every((p) => p.length > 0));
    const back = new Int16Array(4800);
    packets.forEach((p, i) => {
      const frame = codec.decode(p);
      assert.equal(frame.length, 960);
      back.set(frame, i * 960);
    });
    const stats = lagStats(x, back, 960, 2880, 960);
    t.diagnostic(
      `OPUS ch=${codec.channels}: SNR=${stats.snrDb.toFixed(2)} dB corr=${stats.correlation.toFixed(4)} lag=${stats.lag}`,
    );
    assert.ok(stats.correlation > 0.9, `OPUS correlation ${stats.correlation}`);
    codec.dispose();
  }
});

test('codec factory: OPUS encode chunking/padding and empty input', async () => {
  const codec = await createSipCodec('OPUS', 96);
  assert.equal(codec.encode(new Int16Array(0)).length, 0);
  assert.equal(codec.encode(new Int16Array(480)).length, 1); // partial -> padded
  assert.equal(codec.encode(new Int16Array(960)).length, 1);
  assert.equal(codec.encode(new Int16Array(1920)).length, 2);
  codec.dispose();
});

test('codec factory: OPUS PLC on empty packet (fresh codec -> silence, no throw)', async () => {
  const codec = await createSipCodec('OPUS', 96);
  const plc = codec.decode(Buffer.alloc(0));
  assert.equal(plc.length, 960);
  assert.ok(maxAbs(plc) <= 4, `fresh PLC max abs ${maxAbs(plc)}`);
  // Still works after real frames have flowed.
  codec.encode(makeSine(960, 1000, 48000));
  const plc2 = codec.decode(Buffer.alloc(0));
  assert.equal(plc2.length, 960);
  codec.dispose();
});

test('codec factory: OPUS variable-duration packet (40 ms -> 1920 samples)', async () => {
  // A single 40 ms Opus packet cannot be produced by the adapter (it emits
  // 20 ms frames), so encode one with the raw libopus-wasm encoder at
  // frameSize=1920 and verify our decoder surfaces both frames.
  const dynamicImport = new Function('specifier', 'return import(specifier)') as (
    specifier: string,
  ) => Promise<unknown>;
  const mod = (await dynamicImport('libopus-wasm')) as {
    createEncoder(o: object): Promise<{ encode(pcm: Int16Array): Uint8Array; free(): void }>;
  };
  const raw = await mod.createEncoder({ sampleRate: 48000, channels: 2, bitrate: 32000, frameSize: 1920 });
  const stereo = new Int16Array(1920 * 2);
  const mono = makeSine(1920, 1000, 48000);
  for (let i = 0; i < 1920; i += 1) {
    stereo[2 * i] = mono[i]!;
    stereo[2 * i + 1] = mono[i]!;
  }
  const packet = Buffer.from(raw.encode(stereo));
  raw.free();
  assert.ok(packet.length > 0);

  const codec = await createSipCodec('OPUS', 96);
  const out = codec.decode(packet);
  assert.equal(out.length, 1920);
  assert.ok(rms(out, 480, 1440) > 1000, `40 ms decode RMS ${rms(out, 480, 1440)}`);
  codec.dispose();
});

test('codec factory: OPUS complexity option is best-effort (valid + invalid)', async () => {
  const ok = await createSipCodec('OPUS', 96, { opusComplexity: 5 });
  const packets = ok.encode(makeSine(960, 440, 48000));
  assert.equal(packets.length, 1);
  assert.equal(ok.decode(packets[0]!).length, 960);
  ok.dispose();

  // Out of range: must not fail creation (falls back to default complexity).
  const fallback = await createSipCodec('OPUS', 96, { opusComplexity: 99 });
  assert.equal(fallback.encode(makeSine(960, 440, 48000)).length, 1);
  fallback.dispose();
});

test('codec factory: PLC for G.711 (exact zeros) and G722 (silence codewords)', async () => {
  const pcma = await createSipCodec('PCMA', 8);
  const silence8 = pcma.decode(Buffer.alloc(0));
  assert.equal(silence8.length, 160);
  assert.ok([...silence8].every((v) => v === 0));
  pcma.dispose();

  const g722 = await createSipCodec('G722', 9);
  const silence16 = g722.decode(Buffer.alloc(0));
  assert.equal(silence16.length, 320);
  assert.ok(maxAbs(silence16) <= 8, `G722 PLC max abs ${maxAbs(silence16)}`);
  // Partial packet is padded with silence codewords: still whole frames out.
  const partial = g722.decode(Buffer.alloc(80, 0xfa));
  assert.equal(partial.length, 320);
  g722.dispose();
});

test('codec factory: reset() reproducibility (G722 + G.711 stateless)', async () => {
  const g722 = await createSipCodec('G722', 9);
  const x = makeSine(320, 1000, 16000);
  const first = g722.encode(x)[0]!;
  g722.encode(makeSine(320, 3000, 16000));
  g722.reset();
  assert.ok(g722.encode(x)[0]!.equals(first));
  g722.dispose();

  const pcmu = await createSipCodec('PCMU', 0);
  pcmu.reset(); // must be a harmless no-op
  assert.equal(pcmu.encode(makeSine(160, 440, 8000))[0]!.length, 160);
  pcmu.dispose();
});

test('codec factory: dispose() is idempotent for every codec', async () => {
  for (const name of ['PCMA', 'PCMU', 'G722', 'OPUS'] as const) {
    const codec: AudioCodec = await createSipCodec(name, 96);
    codec.dispose();
    codec.dispose(); // second call must not throw
  }
});
