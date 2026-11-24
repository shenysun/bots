# 采用 MySQL（Drizzle ORM）并强制全局表名前缀 `bots_`

受限于团队基础设施仅支持 MySQL 且多服务可能共享同一数据库实例，服务端持久化层统一采用 MySQL 8.0+ 配合 `mysql2` 与 `drizzle-orm/mysql2`（避免 Prisma 二进制产物跨平台与多包冲突），并通过 Drizzle 的 `mysqlTableCreator((name) => \`bots_${name}\`)` 在架构入口强制所有数据表（及索引命名 `idx_bots_*` / `uq_bots_*`）携带唯一前缀 `bots_`，杜绝共享库命名冲突。
