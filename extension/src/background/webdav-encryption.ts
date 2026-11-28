import { seal, unseal } from './encryption'
import { DavError } from './webdav-request'

const format = 'tabnest-aes-gcm-v1'
const iterations = 600_000
const encoder = new TextEncoder()

function encode(bytes: Uint8Array) {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192))
  }
  return btoa(binary)
}

function decode(value: unknown) {
  if (typeof value !== 'string') throw new Error('Invalid encrypted data')
  return Uint8Array.from(atob(value), character => character.charCodeAt(0))
}

async function deriveKey(passphrase: string, salt: Uint8Array<ArrayBuffer>) {
  const password = await crypto.subtle.importKey('raw', encoder.encode(passphrase), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, password,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

export async function encryptWebDav(text: string, passphrase: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const key = await deriveKey(passphrase, salt)
  const { iv, ciphertext } = await seal(key, text, format)
  return JSON.stringify({ format, salt: encode(salt), iv: encode(iv), ciphertext: encode(new Uint8Array(ciphertext)) })
}

export async function decryptWebDav(text: string, passphrase?: string) {
  const envelope = JSON.parse(text)
  if (envelope?.format !== format) return { text }
  if (!passphrase) throw new DavError('云端资料已加密，请使用相同的同步口令连接。', 422)
  try {
    const salt = decode(envelope.salt)
    const iv = decode(envelope.iv)
    const ciphertext = decode(envelope.ciphertext)
    if (salt.length !== 16 || iv.length !== 12 || ciphertext.length < 16) throw new Error('Invalid encryption fields')
    const key = await deriveKey(passphrase, salt)
    return { text: await unseal(key, { iv, ciphertext: ciphertext.buffer }, format), encrypted: true as const }
  } catch {
    throw new DavError('无法解密云端资料。请核对同步口令，或检查云端文件是否损坏。', 422)
  }
}
