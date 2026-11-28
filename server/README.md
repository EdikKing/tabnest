# TabNest 服务端与恢复

## 启动和配对

在仓库根目录为 Compose 配置 `TABNEST_POSTGRES_PASSWORD`。Go 服务使用 PostgreSQL 17，API 默认绑定宿主机的 `127.0.0.1:8080`。

```sh
docker compose -f deploy/docker-compose.yml up --build -d --wait
curl -fsS http://127.0.0.1:8080/api/v1/healthz
docker compose -f deploy/docker-compose.yml exec -T api tabnest pair
```

进入 `extension/` 运行 `npm ci` 后，可在仓库根目录运行 `./deploy/package-extension.sh`。将生成的 ZIP 解压，打开 `chrome://extensions/`，启用「开发者模式」，再选择「加载已解压的扩展程序」。选择包含 `manifest.json` 的目录。开发时也可直接加载 `extension/dist`。从上一版升级时，更新原来的解压目录，再在扩展管理页重新加载，以沿用原扩展 ID 和本机数据。

在中文侧边栏的「设备同步」填写地址、设备名称和一次性配对码。需要发布既有本机资料时勾选上传。首台设备也可从侧边栏生成后续设备的配对码，每个码有效 10 分钟。已有 M4 配对设备升级扩展后会自动刷新同步游标。

Compose 使用独立命名卷保存数据库和备份，普通停止和重新创建容器会保留卷。数据库端口留在内部网络，WebSocket 通知由一个 Go 实例管理。

## HTTPS 和 WSS

使用已签发的证书链和私钥时，将域名解析到部署主机，并配置以下环境变量。证书链和私钥文件均使用宿主机绝对路径。

```sh
export TABNEST_HTTPS_HOST=tabnest.example.com
export TABNEST_TLS_CERT_FILE=/absolute/path/fullchain.pem
export TABNEST_TLS_KEY_FILE=/absolute/path/privkey.pem
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.https.yml up -d --build --wait
curl -fsS "https://${TABNEST_HTTPS_HOST}/api/v1/healthz"
```

填写 `https://tabnest.example.com` 作为桌面扩展的服务器地址。HTTPS 服务默认发布在 443 端口，`TABNEST_HTTPS_PORT` 可改端口，`TABNEST_HTTPS_BIND` 可限制监听地址。Caddy 使用同一入口转发 REST 请求及 `/api/v1/ws` 的 WebSocket 升级请求。证书续期后重建 HTTPS 容器以加载新证书。后续管理整个部署时继续传入两个 Compose 文件。 [Caddy 反向代理文档](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)

## 逻辑快照

侧边栏打开「设备同步」→「历史快照」，可创建、预览和恢复逻辑组及标签。手动恢复把快照中的条目写为共享新版本，沿用原 UUID，并保留此后新增的记录和各设备已打开的页面。预览后如果共享版本变化，需要重新预览。删除与恢复在同一事务保留此前的数据。

历史保留 30 天。默认每 15 分钟生成一个定时快照，仅在版本变化时重复记录。设置 `TABNEST_SNAPSHOT_INTERVAL_MINUTES=5` 可缩短间隔。

## PostgreSQL 备份与整库恢复

`backup` 服务在启动时和之后每天生成一次 PostgreSQL 自定义格式备份，保留近 30 天。可通过 `TABNEST_BACKUP_INTERVAL_SECONDS` 配置间隔。每份备份目录包含 `tabnest.dump` 和 `SHA256SUMS`，涵盖数据库中的共享记录、设备、快照、墓碑、操作回执和同步游标。 [PostgreSQL pg_dump](https://www.postgresql.org/docs/17/app-pgdump.html)

```sh
docker compose -f deploy/docker-compose.yml logs --tail 20 backup
docker compose -f deploy/docker-compose.yml exec -T backup /ops/backup.sh
```

手动备份命令会打印备份目录。可用 `docker compose -f deploy/docker-compose.yml cp backup:/backups/<备份目录名> ./` 将整个目录另存。备份包含浏览记录和设备凭据哈希，按资料库同等级保护。整库恢复只使用可信备份。 [PostgreSQL pg_restore](https://www.postgresql.org/docs/17/app-pgrestore.html)

恢复前选定备份和一个未使用的 PostgreSQL 库名。切换期间保留旧数据库以便核对。以下示例使用 `tabnest_restored`，在同一个 Compose 项目下运行。

```sh
docker compose -f deploy/docker-compose.yml stop api
docker compose -f deploy/docker-compose.yml run --rm --no-deps \
  --entrypoint /ops/restore.sh backup '<备份目录名>' tabnest_restored
export TABNEST_DATABASE=tabnest_restored
docker compose -f deploy/docker-compose.yml up -d --wait
```

恢复脚本核对 SHA-256，并在新库中以事务执行恢复。它保留备份中的设备 ID 和令牌哈希，同时作废备份中的配对码。如果原库可访问，还会保留备份之后发生的设备撤销。若只能使用备份，先核对授权设备再启用外网访问。切换后将 `TABNEST_DATABASE` 写入部署使用的环境配置，以便后续 Compose 操作继续使用该数据库。

两端会识别恢复后的同步世代并重新读取资料库，即使游标数值被后续写入追平也能识别换代。备份之后才配对的设备需要重新配对。回档前尚未同步的本机操作会保留在「设备同步」中，可导出核对。整库恢复的共享数据截止于备份点。

## 开发与验证

在 `server/` 设置 `TABNEST_DATABASE_URL` 后可运行 `go run ./cmd/tabnest serve`。使用 `TABNEST_LISTEN` 可修改监听地址，启动时自动迁移。

```sh
cd server
go test ./...
TABNEST_TEST_DATABASE_URL='postgresql://USER@127.0.0.1:5432/DB?sslmode=disable' go test -race -v ./...
```

集成测试使用独立 schema，测试角色需有创建 schema 的权限。没有连接串时跳过 PostgreSQL 集成测试。
