import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'

const DIGEST_PATTERN = /^[a-f0-9]{64}$/
const PREFIX_PATTERN = /^[a-f0-9]{2}$/
const CANONICAL_ROOTS = [
  { directory: 'objects', kind: 'image' },
  { directory: 'file-objects', kind: 'file' },
]
const EXPECTED_TOP_LEVEL = new Set(['objects', 'file-objects', 'files', 'tmp'])

async function statOrNull(target) {
  try {
    return await stat(target)
  } catch {
    return null
  }
}

function relativeAttachmentPath(...segments) {
  return ['attachments', 'v1', ...segments].join('/')
}

async function hashFile(file, info, hashCache) {
  const cacheKey = `${file}\0${info.size}\0${info.mtimeMs}`
  const cached = hashCache?.get(cacheKey)
  if (cached) return { ...cached, cached: true }

  const hash = createHash('sha256')
  let bytes = 0
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk)
    bytes += chunk.length
  }
  const result = { sha256: hash.digest('hex'), bytes }
  if (hashCache && bytes === info.size) hashCache.set(cacheKey, result)
  return { ...result, cached: false }
}

function addIssue(issues, code, message, relativePath = null) {
  issues.push({ scope: 'attachment', code, message, relativePath })
}

/**
 * Index DSH's content-addressed attachment store. Canonical image/file objects
 * are hash-verified; display-name aliases under files/ reference a canonical
 * file object and are never treated as another copy of the bytes.
 */
export async function scanAttachments({ dshHome, hashCache = null, onProgress = null }) {
  const rootRelative = 'attachments/v1'
  const root = path.join(dshHome, 'attachments', 'v1')
  const rootInfo = await statOrNull(root)
  const empty = {
    root: rootRelative,
    exists: false,
    hashMode: 'sha256-content',
    objects: [],
    aliases: [],
    counts: {
      imageObjects: 0,
      imageBytes: 0,
      fileObjects: 0,
      fileBytes: 0,
      objectBytes: 0,
      verifiedObjects: 0,
      invalidObjects: 0,
      aliases: 0,
      validAliases: 0,
      invalidAliases: 0,
    },
    stats: {
      hashesFromCache: 0,
      hashesComputed: 0,
    },
    issues: [],
  }
  if (!rootInfo?.isDirectory()) return empty

  const issues = []
  const objects = []
  const aliases = []
  let hashesFromCache = 0
  let hashesComputed = 0

  try {
    const topEntries = await readdir(root, { withFileTypes: true })
    for (const entry of topEntries) {
      if (!entry.isDirectory() || !EXPECTED_TOP_LEVEL.has(entry.name)) {
        addIssue(
          issues,
          'unexpected_attachment_entry',
          `附件的非白名单顶层条目未纳入清单：${entry.name}`,
          relativeAttachmentPath(entry.name),
        )
      }
    }
  } catch (error) {
    addIssue(issues, 'attachments_unreadable', `附件根目录读取失败：${error.message}`, rootRelative)
  }

  for (const { directory, kind } of CANONICAL_ROOTS) {
    const kindDir = path.join(root, directory)
    const kindInfo = await statOrNull(kindDir)
    if (!kindInfo?.isDirectory()) continue

    let prefixes
    try {
      prefixes = await readdir(kindDir, { withFileTypes: true })
    } catch (error) {
      addIssue(issues, 'attachment_objects_unreadable', `${directory} 目录读取失败：${error.message}`, relativeAttachmentPath(directory))
      continue
    }

    for (const prefix of prefixes) {
      const prefixPath = path.join(kindDir, prefix.name)
      if (!prefix.isDirectory() || !PREFIX_PATTERN.test(prefix.name)) {
        addIssue(
          issues,
          'unexpected_attachment_prefix',
          `附件对象前缀目录格式异常，未纳入清单：${directory}/${prefix.name}`,
          relativeAttachmentPath(directory, prefix.name),
        )
        continue
      }

      let entries
      try {
        entries = await readdir(prefixPath, { withFileTypes: true })
      } catch (error) {
        addIssue(issues, 'attachment_prefix_unreadable', `附件前缀目录读取失败：${directory}/${prefix.name}`, relativeAttachmentPath(directory, prefix.name))
        continue
      }

      for (const entry of entries) {
        const relativePath = relativeAttachmentPath(directory, prefix.name, entry.name)
        if (!entry.isFile()) {
          addIssue(issues, 'unexpected_attachment_object_entry', `附件对象不是普通文件：${relativePath}`, relativePath)
          continue
        }
        if (!DIGEST_PATTERN.test(entry.name) || entry.name.slice(0, 2) !== prefix.name) {
          addIssue(issues, 'invalid_attachment_object_name', `附件对象名不是匹配前缀的 SHA-256：${relativePath}`, relativePath)
          continue
        }

        const file = path.join(prefixPath, entry.name)
        const info = await statOrNull(file)
        if (!info?.isFile()) {
          addIssue(issues, 'attachment_object_missing', `附件对象在扫描时消失：${relativePath}`, relativePath)
          continue
        }

        let verified = false
        let actualSha256 = null
        try {
          const hashed = await hashFile(file, info, hashCache)
          actualSha256 = hashed.sha256
          verified = hashed.bytes === info.size && hashed.sha256 === entry.name
          if (hashed.cached) hashesFromCache += 1
          else hashesComputed += 1
          if (!verified) {
            addIssue(
              issues,
              'attachment_digest_mismatch',
              `附件对象内容哈希与文件名不一致：${relativePath}`,
              relativePath,
            )
          }
        } catch (error) {
          addIssue(issues, 'attachment_hash_failed', `附件对象内容哈希读取失败：${relativePath}（${error.message}）`, relativePath)
        }

        objects.push({
          kind,
          digest: entry.name,
          sizeBytes: info.size,
          relativePath,
          verified,
          ...(verified ? {} : { actualSha256 }),
        })
        if (objects.length === 1 || objects.length % 25 === 0) {
          onProgress?.({ message: `校验附件对象 ${objects.length} 个`, completed: objects.length })
        }
      }
    }
  }

  const canonicalFiles = new Map(
    objects.filter(item => item.kind === 'file').map(item => [item.digest, item]),
  )
  onProgress?.({ message: `校验附件显示名（规范对象 ${objects.length} 个）`, completed: objects.length })
  const filesDir = path.join(root, 'files')
  const filesInfo = await statOrNull(filesDir)
  if (filesInfo?.isDirectory()) {
    let prefixes = []
    try {
      prefixes = await readdir(filesDir, { withFileTypes: true })
    } catch (error) {
      addIssue(issues, 'attachment_aliases_unreadable', `附件显示名目录读取失败：${error.message}`, relativeAttachmentPath('files'))
    }

    for (const prefix of prefixes) {
      if (!prefix.isDirectory() || !PREFIX_PATTERN.test(prefix.name)) {
        addIssue(
          issues,
          'unexpected_attachment_alias_prefix',
          `附件显示名目录前缀格式异常，未纳入清单：files/${prefix.name}`,
          relativeAttachmentPath('files', prefix.name),
        )
        continue
      }
      const prefixPath = path.join(filesDir, prefix.name)
      let digestEntries
      try {
        digestEntries = await readdir(prefixPath, { withFileTypes: true })
      } catch (error) {
        addIssue(issues, 'attachment_alias_prefix_unreadable', `附件显示名前缀目录读取失败：files/${prefix.name}`, relativeAttachmentPath('files', prefix.name))
        continue
      }

      for (const digestEntry of digestEntries) {
        const digest = digestEntry.name
        const digestPath = path.join(prefixPath, digest)
        if (!digestEntry.isDirectory() || !DIGEST_PATTERN.test(digest) || digest.slice(0, 2) !== prefix.name) {
          addIssue(
            issues,
            'invalid_attachment_alias_directory',
            `附件显示名目录不是匹配前缀的 SHA-256：files/${prefix.name}/${digest}`,
            relativeAttachmentPath('files', prefix.name, digest),
          )
          continue
        }

        let aliasEntries
        try {
          aliasEntries = await readdir(digestPath, { withFileTypes: true })
        } catch (error) {
          addIssue(issues, 'attachment_alias_directory_unreadable', `附件显示名目录读取失败：files/${prefix.name}/${digest}`, relativeAttachmentPath('files', prefix.name, digest))
          continue
        }

        for (const aliasEntry of aliasEntries) {
          const relativePath = relativeAttachmentPath('files', prefix.name, digest, aliasEntry.name)
          if (!aliasEntry.isFile()) {
            addIssue(issues, 'unexpected_attachment_alias_entry', `附件显示名条目不是普通文件：${relativePath}`, relativePath)
            continue
          }
          const aliasInfo = await statOrNull(path.join(digestPath, aliasEntry.name))
          const canonical = canonicalFiles.get(digest)
          let valid = Boolean(canonical?.verified)
          if (!canonical) {
            addIssue(
              issues,
              'attachment_alias_target_missing',
              `附件显示名找不到规范文件对象：files/${prefix.name}/${digest}/${aliasEntry.name}`,
              relativePath,
            )
          } else if (aliasInfo && aliasInfo.size !== canonical.sizeBytes) {
            valid = false
            addIssue(
              issues,
              'attachment_alias_size_mismatch',
              `附件显示名条目与规范文件对象大小不一致：${relativePath}`,
              relativePath,
            )
          }
          aliases.push({
            digest,
            name: aliasEntry.name,
            sizeBytes: aliasInfo?.size ?? null,
            relativePath,
            valid,
          })
        }
      }
    }
  }

  const imageObjects = objects.filter(item => item.kind === 'image')
  const fileObjects = objects.filter(item => item.kind === 'file')
  return {
    root: rootRelative,
    exists: true,
    hashMode: 'sha256-content',
    objects,
    aliases,
    counts: {
      imageObjects: imageObjects.length,
      imageBytes: imageObjects.reduce((sum, item) => sum + item.sizeBytes, 0),
      fileObjects: fileObjects.length,
      fileBytes: fileObjects.reduce((sum, item) => sum + item.sizeBytes, 0),
      objectBytes: objects.reduce((sum, item) => sum + item.sizeBytes, 0),
      verifiedObjects: objects.filter(item => item.verified).length,
      invalidObjects: objects.filter(item => !item.verified).length,
      aliases: aliases.length,
      validAliases: aliases.filter(item => item.valid).length,
      invalidAliases: aliases.filter(item => !item.valid).length,
    },
    stats: {
      hashesFromCache,
      hashesComputed,
    },
    issues,
  }
}
