const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
let lastTime = 0;
let lastRandom = new Uint8Array(10);

export function createUlid(now = Date.now()): string {
  const bytes = new Uint8Array(10);
  if (now === lastTime) {
    bytes.set(lastRandom);
    for (let i = 9; i >= 0; i--) {
      if (bytes[i] === 0xff) {
        bytes[i] = 0;
      } else {
        bytes[i]++;
        break;
      }
    }
  } else {
    crypto.getRandomValues(bytes);
    lastTime = now;
  }
  lastRandom = bytes;

  let timePart = '';
  let t = now;
  for (let i = 9; i >= 0; i--) {
    timePart = ALPHABET[t % 32] + timePart;
    t = Math.floor(t / 32);
  }

  // Encode 80 random bits -> 16 Crockford chars
  let randPart = '';
  let bits = 0;
  let value = 0;
  for (let i = 0; i < 10; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      randPart += ALPHABET[(value >>> bits) & 31];
    }
  }
  return timePart + randPart.slice(0, 16);
}
