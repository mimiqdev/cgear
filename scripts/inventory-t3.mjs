// Usage: node scripts/inventory-t3.mjs /path/to/pinned/t3code > docs/t3/inventory.md
// Verify from the mmq-studio root with the same command and --check instead of redirection.
import {readFileSync, readdirSync, existsSync} from 'node:fs'
import {join, resolve, dirname} from 'node:path'
import assert from 'node:assert/strict'
const rev='64c0efd6cbbda6866586c0c70b358f1208014f77'
const root=process.argv[2] && resolve(process.argv[2])
assert(root,'Pass the T3 checkout or its extracted codeload archive')
const read=p=>readFileSync(join(root,p),'utf8')
const list=(p,d=true)=>readdirSync(join(root,p),{withFileTypes:true}).filter(e=>d?e.isDirectory():e.isFile()).map(e=>e.name).sort()
const dirs=p=>list(p).filter(x=>!['node_modules','dist','build','.turbo'].includes(x))
const files=p=>list(p,false).filter(x=>/\.(tsx?|md)$/.test(x)&&!/[.](test|spec|testkit)[.]/.test(x))
const link=(p,name=p,d=true)=>'['+name+'](https://github.com/pingdotgg/t3code/'+(d?'tree':'blob')+'/'+rev+'/'+p+')'
const out=['# T3 Code 源码索引','',link('pnpm-workspace.yaml',rev,false)+' · 使用干净检出执行 `node scripts/inventory-t3.mjs <上游目录>`。目录按直接子目录计，文件只列当前层 TS、TSX、Markdown，排除常规 test、spec、testkit。静态声明不代表已注册、已授权或已移植。']
function section(title,items){out.push('','## '+title+'（'+items.length+'）','',items.join(' · '))}
for(const p of ['apps','packages','infra','native','apps/mobile/modules','apps/mobile-nitro/Modules','apps/server/src','apps/server/src/orchestration-v2','apps/server/src/provider','packages/client-runtime/src','apps/desktop/src','apps/web/src','apps/web/src/components','apps/mobile/src','apps/mobile-nitro/src']){
 section(link(p),dirs(p).map(x=>link(p+'/'+x,x)))
}
for(const p of ['apps/server/src','apps/server/src/orchestration-v2','packages/client-runtime/src','packages/contracts/src','apps/web/src/routes','apps/web/src/components/chat','packages/client-runtime/src/state','apps/web/src/components','docs/internals','docs/user']){
 section(link(p)+' 文件',files(p).map(x=>link(p+'/'+x,x.replace(/\.(tsx?|md)$/,''),false)))
}
const c='packages/contracts/src/', rpc=read(c+'rpc.ts')
const methods={}
for(const [name,file] of [['WS_METHODS','rpc'],['ORCHESTRATION_V2_WS_METHODS','orchestrationV2']]){
 const body=read(c+file+'.ts').split('export const '+name+' = {')[1].split('\n}')[0]
 for(const [,k,v] of body.matchAll(/(\w+):\s*"([^"]+)"/g)) methods[name+'.'+k]=v
}
const groups=new Map()
const calls=[...rpc.matchAll(/Rpc\.make\(\s*([\w.]+)/g)]
assert.equal(calls.length,rpc.split('Rpc.make(').length-1)
for(const [,k] of calls){
 const v=methods[k];assert(v,k)
 const prefix=v.split('.')[0]
 if(!groups.has(prefix))groups.set(prefix,[])
 groups.get(prefix).push(v)
}
out.push('','## RPC 声明（'+calls.length+'）','',link(c+'rpc.ts','RPC',false)+' 与 '+link(c+'orchestrationV2.ts','编排契约',false))
for(const [k,vs] of [...groups].sort())out.push('','- **'+k+'**（'+vs.length+'） '+vs.sort().map(v=>'`'+v+'`').join(' '))
const m='apps/server/src/mcp/',tk=m+'toolkits'
const names={}
for(const [key,f] of [['HTML_RENDER_TOOL_NAME','packages/shared/src/htmlRender.ts'],['SEND_TO_USER_TOOL_NAME','packages/shared/src/toolOutput.ts'],['McpToolExposure.TOOL_SEARCH',m+'McpToolExposure.ts']]){
 names[key]=read(f).split('const '+key.split('.').at(-1)+' = "')[1].split('"')[0]
}
let total=0
const tools=dirs(tk).map(x=>{
 const file=tk+'/'+x+'/tools.ts',s=read(file)
 const vs=[...s.matchAll(/Tool\.make\(\s*("[^"]+"|[\w.]+)/g)].map(([,k])=>k.startsWith('"')?JSON.parse(k):names[k])
 assert(vs.length&&vs.every(Boolean)&&vs.length===s.split('Tool.make(').length-1,x)
 total+=vs.length
 return '- '+link(file,x,false)+'（'+vs.length+'） '+vs.map(v=>'`'+v+'`').join(' ')
})
out.push('','## MCP 工具声明（'+tools.length+' 组，'+total+' 项）','','不含运行期代理和第三方工具。','',...tools)
const rendered = out.join('\n') + '\n'
if (process.argv[3] !== '--check') {
  process.stdout.write(rendered)
} else {
  const doc = name => readFileSync(name, 'utf8')
  const inventory = 'docs/t3/inventory.md'
  const architecture = 'docs/t3/architecture.md'
  assert(doc(inventory) === rendered, 'Regenerate the inventory for this revision')
  const rows = doc(architecture).split('\n').filter(line => line.startsWith('| '))
  const mapped = rows.flatMap(row => row.split('|')[2].trim().split(', '))
  for (const dir of dirs('apps/server/src')) {
    assert.equal(mapped.filter(name => name === dir).length, 1, 'Server module mapping: ' + dir)
  }
  let count = 0
  for (const file of [inventory, architecture, 'docs/t3/coverage.md', 'docs/t3/orchestration.md',
                      'T3_CODE_SCOPE.md', 'README.md']) {
    for (const [, href] of doc(file).matchAll(/\]\(([^)]+)\)/g)) {
      const path = href.split('#')[0]
      const upstream = path.match(/^https:\/\/github\.com\/pingdotgg\/t3code\/(blob|tree)\/([^/]+)\/(.+)$/)
      if (upstream) {
        assert(existsSync(join(root, upstream[3])), href)
      } else if (!path.startsWith('https://')) {
        assert(existsSync(resolve(dirname(file), path)), file + ' → ' + href)
      } else continue
      count++
    }
  }
  console.log('Inventory matches, all server directories mapped once, checked %d paths.', count)
}
