# 链式代理实施方案

## 目标

为 `/singbox`、`/clash`、`/surge` 增加代理链能力。调用方只描述入口到出口的节点顺序，输出 Builder 映射到目标客户端的原生链路字段。

链路方向统一为：

```text
客户端 -> Entry -> Relay -> Exit -> 目标地址
```

调用参数中的顺序也是流量顺序：

```text
proxy_chain=Entry,Relay,Exit
```

## 范围

第一阶段支持已经解析到本地的代理节点。支持 Sing-box、Mihomo/Clash Meta 和 Surge。`/xray` 当前是订阅内容透传接口，没有统一配置 Builder，因此不纳入第一阶段。

第一阶段不改变协议 URL 语法，不把链路逻辑放入 ShadowSocks、VMess、VLESS 等协议 Parser，也不默认改写远程 provider 中的每一个节点。

## 外部接口

### 单条链路

三个输出接口都接受同名查询参数：

```text
/singbox?config=...&proxy_chain=Entry,Relay,Exit
/clash?config=...&proxy_chain=Entry,Relay,Exit
/surge?config=...&proxy_chain=Entry,Relay,Exit
```

参数值必须经过 URL 编码。节点名中的逗号不支持，节点名中的空格可以保留。

### 多条链路

使用 JSON 数组表示多条独立链路：

```text
proxy_chain=[["Entry","Exit-A"],["Entry","Relay-B","Exit-B"]]
```

为了兼容短 URL，单条链路也接受 JSON 数组：

```text
proxy_chain=["Entry","Relay","Exit"]
```

解析顺序为 JSON 数组、逗号分隔字符串。空值等同于未启用链路。

### 错误响应

链路参数存在但无效时返回 HTTP 400，不静默生成直连配置。错误消息需要包含以下信息：

- `proxy_chain` 格式错误
- 引用的节点不存在
- 节点重复
- 链路形成环路
- 多条链路中存在同一个出口节点

## 内部数据模型

保持现有代理对象格式不变，在 Builder 层维护独立的链路关系：

```js
{
  target: 'Relay',
  upstream: 'Entry'
}
```

`target` 表示需要通过上游连接的节点，`upstream` 表示它的底层代理。示例链路 `Entry,Relay,Exit` 解析为：

```js
[
  { target: 'Relay', upstream: 'Entry' },
  { target: 'Exit', upstream: 'Relay' }
]
```

不建议把统一字段命名为 `detour` 或 `dialer-proxy`。这两个名称属于输出格式，直接放入内部对象会让跨格式转换产生语义泄漏。

## 配置优先级

按以下顺序处理链路：

1. 请求参数 `proxy_chain`
2. 输入完整配置中已有的原生链路字段
3. 无链路

请求参数出现时，它覆盖相同目标节点的已有链路。未被请求参数覆盖的已有链路继续保留。输入配置中的链路字段要先转为统一关系，再由目标 Builder 输出。

## 需要修改的文件

### 新增 `src/builders/helpers/proxyChain.js`

提供以下纯函数：

```js
parseProxyChain(value)
validateProxyChains(chains, proxyNames)
mergeProxyChains(existing, requested)
toProxyChainEdges(chains)
```

校验规则如下：

- 每条链路至少包含两个节点
- 节点名必须是非空字符串
- 同一条链路不能重复节点
- 所有节点必须出现在已解析代理列表或允许的代理组列表中
- 一个目标节点只能拥有一个 upstream
- 使用 DFS 检测有向环
- `DIRECT`、`REJECT` 等特殊策略不能作为代理链节点

解析器只返回规范化数据，不负责修改配置。

### 修改 `src/builders/BaseConfigBuilder.js`

构造函数增加可选 `proxyChain` 参数，并保存为 Builder 状态。建议增加：

```js
setProxyChain(value)
getProxyChainEdges()
applyProxyChains()
```

`build()` 的顺序调整为：

```text
解析订阅
-> 合并完整配置
-> 转换并去重代理
-> 合并请求链路和输入链路
-> 校验链路引用
-> applyProxyChains()
-> 创建 selectors、proxy-groups 和 rules
-> 输出配置
```

`applyProxyChains()` 只调用子类提供的格式适配方法，不直接判断目标格式。

### 修改三个 Builder

#### `src/builders/SingboxConfigBuilder.js`

对目标代理添加：

```js
detour: upstream
```

只对实际代理 outbound 添加 `detour`。selector、urltest、direct、dns 和 rule-set 不作为链路目标自动改写。

#### `src/builders/ClashConfigBuilder.js`

对目标代理添加：

```yaml
dialer-proxy: Entry
```

输出前保留现有 `convertProxy()` 的字段清理逻辑。链路参数存在时，应在响应文档和测试中明确要求 Mihomo 或 Clash Meta。

#### `src/builders/SurgeConfigBuilder.js`

在代理字符串末尾追加：

```text
underlying-proxy=Entry
```

追加前需要对 Surge 参数值进行现有的逗号和换行安全处理。已有 `underlying-proxy` 时由请求参数覆盖。

### 修改 `src/app/createApp.jsx`

在 `/singbox`、`/clash`、`/surge` 中读取：

```js
const proxyChain = c.req.query('proxy_chain');
```

构造 Builder 后传入，或调用 `builder.setProxyChain(proxyChain)`。建议使用 setter，减少三个构造函数的位置参数变更。

三条路由应共享一个请求参数解析函数，避免出现某个格式支持链路而另一个格式遗漏的情况。

### 修改订阅解析器

#### `src/parsers/subscription/subscriptionContentParser.js`

完整 Sing-box JSON 的代理 outbound 已经保留原始字段，需要额外识别 `detour` 并转为统一链路元数据。selector 和 urltest 只作为分组，不作为普通代理节点。

#### `src/parsers/convertYamlProxyToObject.js`

读取 Clash 的 `dialer-proxy`，转为统一链路元数据。

#### `src/parsers/convertSurgeProxyToObject.js`

读取 Surge 的 `underlying-proxy`，转为统一链路元数据。

解析阶段不输出另一个客户端的字段，避免 Sing-box 字段进入 Clash 或 Surge 配置。

## 分组和自动选择策略

链路只改变叶子代理的拨号路径，不改变节点名称。因此以下逻辑保持现有行为：

- `Node Select` 仍然引用出口节点
- `Auto Select` 仍然测速出口节点
- 国家分组仍然按出口节点国家分组
- 自定义规则组仍然引用出口节点
- 用户自定义 proxy-group 仍然使用原节点名

入口和中继节点如果没有被任何选择组直接引用，仍然会保留在最终代理列表中，供链路字段引用。

## Provider 策略

### Clash

当链路的目标节点来自自动 `proxy-providers` 时，使用 provider 的 `override.dialer-proxy`。如果一个 provider 中需要多个不同入口，必须拆分 provider 或转为本地解析节点。

### Sing-box

第一阶段只对本地解析出的 outbound 添加 `detour`。`outbound_providers` 只负责下载和动态加载，不能假设可以逐节点注入链路。

### Surge

当前 Builder 生成本地 `[Proxy]` 条目。provider 代理若不能安全映射为 `[Proxy]` 条目，应返回明确错误，不输出部分链路配置。

## DNS、规则集和订阅下载

代理链不自动改变 DNS、规则集下载和订阅下载路径。需要分别处理：

- Sing-box 规则集继续使用 `download_detour`
- 订阅下载需要单独的下载 detour 配置
- Clash provider 使用其自身的 `override.dialer-proxy`
- Surge 订阅下载遵循现有托管配置机制

这样可以避免节点连接走链路而 DNS 或规则集意外直连。

## 客户端兼容矩阵

| 输出 | 原生字段 | 第一阶段策略 |
| --- | --- | --- |
| Sing-box | `detour` | 支持本地代理节点 |
| Mihomo/Clash Meta | `dialer-proxy` | 支持本地节点和 provider override |
| Surge | `underlying-proxy` | 支持本地 `[Proxy]` 节点 |
| Xray | 无统一 Builder | 暂不支持 |

UDP 类入口节点、WireGuard、Reality、特殊 QUIC 传输的实际可用性取决于目标客户端和上游节点。第一阶段不伪造协议兼容性，配置可以生成，但应在文档中标记为客户端相关能力。

## 测试计划

新增 `test/proxy-chain.test.js`，使用现有 Builder 测试风格。

### 解析和校验

- 逗号格式单链路
- JSON 单链路
- JSON 多链路
- 空值
- 少于两个节点
- 节点不存在
- 节点重复
- 两条链路共享同一出口
- 环路
- `DIRECT` 和 `REJECT`

### 输出格式

- Sing-box 生成正确的 `detour` 顺序
- Clash 生成正确的 `dialer-proxy` 顺序
- Surge 生成正确的 `underlying-proxy` 顺序
- 两级和三级链路
- 多条独立链路
- 节点名包含空格
- 原有链路被请求参数覆盖
- 没有 `proxy_chain` 时现有快照和行为不变

### 完整配置转换

- Sing-box `detour` 转 Clash `dialer-proxy`
- Clash `dialer-proxy` 转 Surge `underlying-proxy`
- Surge `underlying-proxy` 转 Sing-box `detour`
- selector、urltest、proxy-group 不被误识别为叶子代理

### 回归测试

```text
npm test
npx vitest test/proxy-chain.test.js
```

## 实施阶段

### 阶段一

实现统一解析器、校验器、三个 Builder 输出和三个路由参数接入。完成本地节点链路。

验收条件是三个输出格式都能生成三级链路，非法链路全部返回 400，未带参数的现有测试保持通过。

### 阶段二

补齐完整配置中的原生链路字段转换，并增加跨格式转换测试。

验收条件是链路从 Sing-box、Clash、Surge 任一输入转换到另外两种输出时不丢失。

### 阶段三

实现 Clash provider override，补充 provider 与链路的冲突错误。

验收条件是 provider 节点通过指定入口连接，且订阅下载路径行为可验证。

### 阶段四

在 `D:\Code\CF-Workers-SUB` 的调用层加入链路参数生成和前端配置入口。调用层只负责传递参数，不重复实现链路校验。

## 发布和回滚

发布前执行：

```text
npm test
npm run build
```

先只启用 API 参数，不默认给现有订阅增加链路。出现客户端兼容问题时，删除调用方的 `proxy_chain` 参数即可回滚，不需要改变协议 Parser 或存储格式。

## 完成标准

以下条件全部满足才算完成：

1. 三个 Builder 共享同一链路语义。
2. 链路方向和节点顺序在三个输出中一致。
3. 非法节点、环路和冲突配置会被拒绝。
4. 完整配置跨格式转换不会丢失链路。
5. provider 行为有明确支持范围。
6. `/xray` 的暂不支持行为有文档说明。
7. 新增测试通过，完整 Vitest 和构建命令通过。
8. `CF-Workers-SUB` 只传递链路参数，不复制核心逻辑。

## 节点分组扩展（新版契约）

调用层通过 `proxy_groups` 传递节点分组配置，支持向后兼容的数组形式与完整控制的对象形式：

```json
{
  "mode": "merge",
  "defaultGroup": "🚀 主选择",
  "groups": [
    {
      "name": "🇭🇰 香港入口",
      "type": "url-test",
      "proxies": ["HK-01", "HK-02"],
      "filter": "^HK-",
      "exclude": "过期|流量",
      "includeAll": false,
      "url": "https://www.gstatic.com/generate_204",
      "interval": 300,
      "tolerance": 50
    },
    {
      "name": "🇺🇸 美国落地",
      "type": "select",
      "proxies": ["US-01", "US-02"]
    }
  ],
  "disabled": ["Auto Select"],
  "order": ["🇭🇰 香港入口", "🇺🇸 美国落地", "Node Select"]
}
```

- `mode`: `"merge"`（默认，覆写同名系统组、支持 `disabled` 移除系统组与 `order` 排序，新分组自动暴露给未覆写的系统选择组）或 `"replace"`（仅输出声明的分组，直连/拦截规则保持 `DIRECT`/`REJECT`，其余未声明组名的分流规则、兜底与 Sing-Box DNS detour 重定向到 `defaultGroup`）。
- 支持分组互相引用与分组环路检测；`type` 支持 `select`、`url-test`、`fallback`（Sing-Box 中 `fallback` 映射为 `urltest`）。
- 三个 Builder 分别输出 Sing-Box `selector`/`urltest`、Mihomo `proxy-groups` 和 Surge `[Proxy Group]`；`/xray` 忽略该参数。

## 链式代理分组跳点与结构化契约

`proxy_chain` 除兼容逗号单链（`Entry,Exit`）和数组格式（`[["Entry","Exit"]]`）外，支持结构化链路数组：

```json
[
  {
    "name": "香港进美区出",
    "nodes": ["🇭🇰 香港入口", "🇺🇸 美国落地"],
    "enabled": true
  }
]
```

- 每一跳均可指定**具体节点**或**节点分组**。
- 分组作为前置跳点（`upstream`）时，直接写入下游节点的 `detour` / `dialer-proxy` / `underlying-proxy`。
- 分组作为目标跳点（`target`）时，自动递归展开其包含的全部叶子代理节点并统一设置前置代理。
- 在「代理链路边 + 分组包含边」联合有向图上执行 DFS 环路校验，防止 `Exit -> EntryGroup -> Exit` 等循环拨号配置。
