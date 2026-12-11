import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSipMessage,
  getHeader,
  getHeaders,
  parseCSeq,
  parseSipMessage,
  parseTag,
} from '../src/sip/parser';
import {
  buildAuthorizationHeader,
  computeResponse,
  md5hex,
  parseDigestChallenge,
} from '../src/sip/digest';
import {
  buildSdpAnswer,
  buildSdpOffer,
  parseSdp,
  selectCodec,
} from '../src/sip/sdp';

test('parser: request with compact forms, multi Via, folded line and body', () => {
  const raw = [
    'INVITE sip:+15551234567@provider.test SIP/2.0',
    'v: SIP/2.0/UDP 127.0.0.1:5060;branch=z9hG4bK-a;rport',
    'Via: SIP/2.0/UDP 127.0.0.1:5061;branch=z9hG4bK-b',
    'f: "Alice" <sip:+15551234567@provider.test>;tag=abc123',
    't: <sip:1001@provider.test>',
    'i: call-42@provider.test',
    'CSeq: 17 INVITE',
    'm: <sip:+15551234567@127.0.0.1:5060;transport=udp>',
    'c: application/sdp',
    'l: 11',
    'X-Long-Header: first',
    '\t second part',
    '',
    'hello=world',
  ].join('\r\n');

  const msg = parseSipMessage(raw);
  assert.equal(msg.isRequest, true);
  assert.equal(msg.method, 'INVITE');
  assert.equal(msg.statusCode, null);
  assert.equal(msg.body, 'hello=world');
  assert.equal(msg.raw, raw);

  // Compact forms normalised to long lowercase names.
  assert.equal(getHeader(msg, 'from'), '"Alice" <sip:+15551234567@provider.test>;tag=abc123');
  assert.equal(getHeader(msg, 'f'), getHeader(msg, 'from'));
  assert.equal(getHeader(msg, 'to'), '<sip:1001@provider.test>');
  assert.equal(getHeader(msg, 'call-id'), 'call-42@provider.test');
  assert.equal(getHeader(msg, 'i'), 'call-42@provider.test');
  assert.equal(getHeader(msg, 'contact'), '<sip:+15551234567@127.0.0.1:5060;transport=udp>');
  assert.equal(getHeader(msg, 'content-type'), 'application/sdp');
  assert.equal(getHeader(msg, 'content-length'), '11');
  assert.equal(getHeader(msg, 'cseq'), '17 INVITE');
  assert.deepEqual(parseCSeq(getHeader(msg, 'cseq')), { number: 17, method: 'INVITE' });

  // Repeated headers collected in order.
  assert.deepEqual(getHeaders(msg, 'via'), [
    'SIP/2.0/UDP 127.0.0.1:5060;branch=z9hG4bK-a;rport',
    'SIP/2.0/UDP 127.0.0.1:5061;branch=z9hG4bK-b',
  ]);
  assert.equal(getHeaders(msg, 'very-missing').length, 0);
  assert.equal(getHeader(msg, 'very-missing'), null);

  // Folded line joined onto previous header.
  assert.equal(getHeader(msg, 'x-long-header'), 'first second part');

  assert.equal(parseTag(getHeader(msg, 'from')), 'abc123');
  assert.equal(parseTag('<sip:a@b>'), null);
  assert.equal(parseTag(null), null);
});

test('parser: response with LF line endings and Buffer input', () => {
  const raw =
    'SIP/2.0 401 Unauthorized\n' +
    'Via: SIP/2.0/UDP 127.0.0.1:5060;branch=z9hG4bK-x;received=198.51.100.7;rport=40000\n' +
    'From: <sip:1001@provider.test>;tag=xyz\n' +
    'To: <sip:1001@provider.test>;tag=server-tag\n' +
    'Call-ID: abc@provider.test\n' +
    'CSeq: 1 REGISTER\n' +
    'WWW-Authenticate: Digest realm="provider.test", nonce="n0nce", qop="auth"\n' +
    'Content-Length: 0\n' +
    '\n';
  const msg = parseSipMessage(Buffer.from(raw, 'utf8'));
  assert.equal(msg.isRequest, false);
  assert.equal(msg.method, null);
  assert.equal(msg.statusCode, 401);
  assert.equal(msg.reasonPhrase, 'Unauthorized');
  assert.equal(getHeader(msg, 'www-authenticate'), 'Digest realm="provider.test", nonce="n0nce", qop="auth"');
  assert.equal(parseTag(getHeader(msg, 'to')), 'server-tag');
  assert.equal(msg.body, '');
});

test('parser: request without body', () => {
  const msg = parseSipMessage('OPTIONS sip:provider.test SIP/2.0\r\nCall-ID: a@b\r\nCSeq: 1 OPTIONS\r\n\r\n');
  assert.equal(msg.method, 'OPTIONS');
  assert.equal(msg.body, '');
  assert.equal(getHeader(msg, 'call-id'), 'a@b');
});

test('parser: garbage does not throw', () => {
  const msg = parseSipMessage(Buffer.from([0x00, 0xff, 0x01, 0x02]));
  assert.equal(msg.headers.size, 0);
  const empty = parseSipMessage('');
  assert.equal(empty.method, null);
  assert.equal(empty.statusCode, null);
});

test('builder: auto Content-Length and multi-value headers', () => {
  const body = 'v=0\r\n';
  const raw = buildSipMessage({
    firstLine: 'INVITE sip:bob@example SIP/2.0',
    headers: {
      Via: ['SIP/2.0/UDP a:1;branch=1', 'SIP/2.0/UDP b:2;branch=2'],
      'Call-ID': 'x@y',
      CSeq: '3 INVITE',
    },
    body,
  });
  assert.ok(raw.startsWith('INVITE sip:bob@example SIP/2.0\r\n'));
  assert.ok(raw.includes('Via: SIP/2.0/UDP a:1;branch=1\r\nVia: SIP/2.0/UDP b:2;branch=2\r\n'));
  assert.ok(raw.includes(`Content-Length: ${Buffer.byteLength(body)}\r\n`));
  assert.ok(raw.endsWith('\r\n\r\nv=0\r\n'));

  const reparsed = parseSipMessage(raw);
  assert.equal(getHeaders(reparsed, 'via').length, 2);
  assert.equal(reparsed.body, body);

  // Explicit Content-Length is not duplicated.
  const raw2 = buildSipMessage({
    firstLine: 'SIP/2.0 200 OK',
    headers: { 'Call-ID': 'x@y', 'Content-Length': '0' },
  });
  assert.equal(raw2.match(/Content-Length/g)?.length, 1);
});

test('digest: md5hex known value', () => {
  assert.equal(md5hex('abc'), '900150983cd24fb0d6963f7d28e17f72');
});

test('digest: RFC 2617 example vector', () => {
  const response = computeResponse({
    username: 'Mufasa',
    password: 'Circle Of Life',
    realm: 'testrealm@host.com',
    nonce: 'dcd98b7102dd2f0e8b11d0f600bfb0c093',
    method: 'GET',
    uri: '/dir/index.html',
    qop: 'auth',
    nc: '00000001',
    cnonce: '0a4f113b',
    algorithm: 'MD5',
  });
  assert.equal(response, '6629fae49393a05397450978507c4ef1');
});

test('digest: MD5-sess and SHA-256 variants', () => {
  const base = {
    username: 'Mufasa',
    password: 'Circle Of Life',
    realm: 'testrealm@host.com',
    nonce: 'dcd98b7102dd2f0e8b11d0f600bfb0c093',
    method: 'GET',
    uri: '/dir/index.html',
    qop: 'auth',
    nc: '00000001',
    cnonce: '0a4f113b',
  };
  assert.equal(
    computeResponse({ ...base, algorithm: 'MD5-sess' }),
    '8e3825c57e897f5a0dec6c2d4e5059d0',
  );
  assert.equal(
    computeResponse({ ...base, algorithm: 'SHA-256' }),
    '5abdd07184ba512a22c53f41470e5eea7dcaa3a93a59b630c13dfe0a5dc6e38b',
  );
  assert.equal(
    computeResponse({ ...base, algorithm: 'SHA-256-sess' }),
    'b8822e12417cb7750f4e2b8515f0dcf25b7dd26993e80bee1426201446a7f59b',
  );
  assert.equal(
    computeResponse({ ...base, qop: undefined, nc: undefined, cnonce: undefined, algorithm: 'MD5' }),
    '670fd8c2df070c60b045671b8b24ff02',
  );
});

test('digest: parseDigestChallenge quoted, unquoted and case-insensitive', () => {
  const challenge = parseDigestChallenge(
    'Digest Realm="provider.test", NONCE="abc123", qop="auth,auth-int", algorithm=MD5, opaque="opaque-1"',
  );
  assert.deepEqual(challenge, {
    realm: 'provider.test',
    nonce: 'abc123',
    qop: 'auth,auth-int',
    algorithm: 'MD5',
    opaque: 'opaque-1',
  });

  const unquoted = parseDigestChallenge('digest realm=plain.example, nonce=xyz987, algorithm=SHA-256');
  assert.equal(unquoted?.realm, 'plain.example');
  assert.equal(unquoted?.nonce, 'xyz987');
  assert.equal(unquoted?.algorithm, 'SHA-256');
  assert.equal(unquoted?.qop, undefined);

  assert.equal(parseDigestChallenge('Basic realm="x"'), null);
  assert.equal(parseDigestChallenge('Digest realm="x"'), null); // missing nonce
  assert.equal(parseDigestChallenge(''), null);
});

test('digest: buildAuthorizationHeader fields', () => {
  const header = buildAuthorizationHeader({
    username: '1001',
    realm: 'provider.test',
    nonce: 'n0nce',
    uri: 'sip:provider.test',
    response: 'abcd',
    qop: 'auth',
    nc: '00000001',
    cnonce: 'cafebabe',
    opaque: 'op1',
    algorithm: 'MD5',
  });
  assert.ok(header.startsWith('Digest '));
  assert.ok(header.includes('username="1001"'));
  assert.ok(header.includes('realm="provider.test"'));
  assert.ok(header.includes('nonce="n0nce"'));
  assert.ok(header.includes('uri="sip:provider.test"'));
  assert.ok(header.includes('response="abcd"'));
  assert.ok(header.includes('qop=auth'));
  assert.ok(header.includes('nc=00000001'));
  assert.ok(header.includes('cnonce="cafebabe"'));
  assert.ok(header.includes('opaque="op1"'));
  assert.ok(header.includes('algorithm=MD5'));
});

const OFFER_SDP = [
  'v=0',
  'o=- 123456 123457 IN IP4 198.51.100.10',
  's=-',
  'c=IN IP4 198.51.100.10',
  't=0 0',
  'm=audio 40000 RTP/AVP 8 101',
  'a=rtpmap:8 PCMA/8000/1',
  'a=rtpmap:101 telephone-event/8000',
  'a=fmtp:101 0-16',
  'a=ptime:20',
  'a=sendrecv',
  '',
].join('\r\n');

test('sdp: parse offer with telephone-event', () => {
  const session = parseSdp(OFFER_SDP);
  assert.equal(session.connectionAddress, '198.51.100.10');
  assert.equal(session.audioPort, 40000);
  assert.equal(session.audioProto, 'RTP/AVP');
  assert.equal(session.sendDirection, 'sendrecv');
  assert.equal(session.telephoneEventPt, 101);
  assert.deepEqual(session.codecs, [
    { payloadType: 8, name: 'PCMA', clockRate: 8000, channels: 1 },
    { payloadType: 101, name: 'TELEPHONE-EVENT', clockRate: 8000, channels: 1, fmtp: '0-16' },
  ]);
});

test('sdp: parse media-level connection overrides session level', () => {
  const sdp = [
    'v=0',
    'o=- 1 1 IN IP4 10.0.0.1',
    's=-',
    'c=IN IP4 10.0.0.1',
    't=0 0',
    'm=audio 5000 RTP/AVP 0',
    'c=IN IP4 10.0.0.9',
    'a=rtpmap:0 PCMU/8000/1',
    'a=sendonly',
    '',
  ].join('\r\n');
  const session = parseSdp(sdp);
  assert.equal(session.connectionAddress, '10.0.0.9');
  assert.equal(session.audioPort, 5000);
  assert.equal(session.sendDirection, 'sendonly');
  assert.equal(session.telephoneEventPt, null);
});

test('sdp: parse empty body yields defaults', () => {
  const session = parseSdp('');
  assert.equal(session.connectionAddress, null);
  assert.equal(session.audioPort, null);
  assert.deepEqual(session.codecs, []);
  assert.equal(session.sendDirection, 'sendrecv');
});

test('sdp: buildSdpAnswer PCMA with telephone-event parses back', () => {
  const answer = buildSdpAnswer({
    localAddress: '127.0.0.1',
    localPort: 41000,
    codec: 'PCMA',
    telephoneEventPt: 101,
  });
  assert.ok(answer.includes('v=0\r\n'));
  assert.ok(answer.includes('o=- '));
  assert.ok(answer.includes(' IN IP4 127.0.0.1\r\n'));
  assert.ok(answer.includes('s=-\r\n'));
  assert.ok(answer.includes('c=IN IP4 127.0.0.1\r\n'));
  assert.ok(answer.includes('m=audio 41000 RTP/AVP 8 101\r\n'));
  assert.ok(answer.includes('a=rtpmap:8 PCMA/8000/1\r\n'));
  assert.ok(answer.includes('a=rtpmap:101 telephone-event/8000\r\n'));
  assert.ok(answer.includes('a=ptime:20\r\n'));
  assert.ok(answer.includes('a=sendrecv\r\n'));

  const parsed = parseSdp(answer);
  assert.equal(parsed.audioPort, 41000);
  assert.equal(parsed.connectionAddress, '127.0.0.1');
  assert.deepEqual(selectCodec(parsed), {
    codec: 'PCMA',
    codecName: 'PCMA',
    payloadType: 8,
    telephoneEventPt: 101,
    sampleRate: 8000,
    rtpClockRate: 8000,
    channels: 1,
    fmtp: null,
    proto: 'RTP/AVP',
  });
});

test('sdp: buildSdpAnswer PCMU without telephone-event', () => {
  const answer = buildSdpAnswer({
    localAddress: '127.0.0.1',
    localPort: 42000,
    codec: 'PCMU',
    telephoneEventPt: null,
  });
  assert.ok(answer.includes('m=audio 42000 RTP/AVP 0\r\n'));
  assert.ok(answer.includes('a=rtpmap:0 PCMU/8000/1\r\n'));
  assert.ok(!answer.includes('telephone-event'));
});

test('sdp: buildSdpOffer offers PCMU, PCMA and telephone-event 101', () => {
  const offer = buildSdpOffer({
    localAddress: '127.0.0.1',
    localPort: 43000,
    codec: 'PCMA',
  });
  assert.ok(offer.includes('m=audio 43000 RTP/AVP 0 8 101\r\n'));
  assert.ok(offer.includes('a=rtpmap:0 PCMU/8000/1\r\n'));
  assert.ok(offer.includes('a=rtpmap:8 PCMA/8000/1\r\n'));
  assert.ok(offer.includes('a=rtpmap:101 telephone-event/8000\r\n'));
  const parsed = parseSdp(offer);
  assert.deepEqual(
    parsed.codecs.map((c) => c.name),
    ['PCMU', 'PCMA', 'TELEPHONE-EVENT'],
  );
});

test('sdp: selectCodec prefers PCMA, uses offered payload types, falls back to PCMU', () => {
  const both = parseSdp(OFFER_SDP);
  assert.deepEqual(selectCodec(both), {
    codec: 'PCMA',
    codecName: 'PCMA',
    payloadType: 8,
    telephoneEventPt: 101,
    sampleRate: 8000,
    rtpClockRate: 8000,
    channels: 1,
    fmtp: null,
    proto: 'RTP/AVP',
  });

  const dynamic = parseSdp([
    'v=0',
    'o=- 1 1 IN IP4 10.0.0.1',
    's=-',
    'c=IN IP4 10.0.0.1',
    't=0 0',
    'm=audio 6000 RTP/AVP 97 0 102',
    'a=rtpmap:97 PCMA/8000/1',
    'a=rtpmap:0 PCMU/8000/1',
    'a=rtpmap:102 telephone-event/8000',
    '',
  ].join('\r\n'));
  assert.deepEqual(selectCodec(dynamic), {
    codec: 'PCMA',
    codecName: 'PCMA',
    payloadType: 97,
    telephoneEventPt: 102,
    sampleRate: 8000,
    rtpClockRate: 8000,
    channels: 1,
    fmtp: null,
    proto: 'RTP/AVP',
  });

  const pcmuOnly = parseSdp([
    'v=0',
    'o=- 1 1 IN IP4 10.0.0.1',
    's=-',
    'c=IN IP4 10.0.0.1',
    't=0 0',
    'm=audio 6000 RTP/AVP 0',
    '',
  ].join('\r\n'));
  assert.deepEqual(selectCodec(pcmuOnly), {
    codec: 'PCMU',
    codecName: 'PCMU',
    payloadType: 0,
    telephoneEventPt: null,
    sampleRate: 8000,
    rtpClockRate: 8000,
    channels: 1,
    fmtp: null,
    proto: 'RTP/AVP',
  });

  assert.equal(selectCodec(parseSdp('v=0\r\nm=audio 9 RTP/AVP 111\r\na=rtpmap:111 OPUS/48000/2\r\n')), null);
  assert.equal(selectCodec(parseSdp('')), null);
});
