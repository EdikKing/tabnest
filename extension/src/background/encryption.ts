export interface SealedValue {
  iv: Uint8Array<ArrayBuffer>
  ciphertext: ArrayBuffer
}

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

export function generateStorageKey() {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

export async function seal(key: CryptoKey, value: string, scope: string): Promise<SealedValue> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(scope) },
    key, encoder.encode(value))
  return { iv, ciphertext }
}

export async function unseal(key: CryptoKey, { iv, ciphertext }: SealedValue, scope: string) {
  const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(scope) }, key, ciphertext)
  return decoder.decode(clear)
}
