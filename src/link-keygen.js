import path from 'node:path'
import { writeNewLinkKey } from './link-crypto.js'

const target = process.argv[2]
if (!target) {
  console.error('用法：node src/link-keygen.js <密钥文件路径>')
  process.exit(2)
}
const file = path.resolve(target)
try {
  await writeNewLinkKey(file)
  console.log(`已生成 32 字节连接密钥：${file}`)
  console.log('请将此文件安全复制到目标接收端；密钥内容不会在终端显示。')
} catch (error) {
  console.error(`生成连接密钥失败：${error.message}`)
  process.exit(1)
}
