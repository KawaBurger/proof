#!/usr/bin/env python3
"""Rehearse recovery using only a disposable, offline Compose PG17 and test keys."""
import hashlib
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
from types import SimpleNamespace

sys.dont_write_bytecode = True
from recovery import ROOT, TOOLS_ENV, Postgres, compose, main, require, run


def seed(pg, builds):
    # Load only the application's migration definitions, never its configuration.
    sql = run(['node', '--import', 'tsx', '--input-type=module', '-e', """
        import { migrations } from './server/db/schema.ts';
        console.log('CREATE TABLE proof_migrations (version integer primary key, applied_at timestamptz NOT NULL DEFAULT clock_timestamp());');
        for (const {version, sql} of migrations) console.log(sql, 'INSERT INTO proof_migrations(version) VALUES (' + version + ');');
    """], '无法读取迁移，请先运行 npm ci。').decode()

    def save(folder, extension, data):
        digest = hashlib.sha256(data).hexdigest()
        directory = builds / folder
        directory.mkdir(parents=True, exist_ok=True)
        (directory / (digest + extension)).write_bytes(data)
        return digest

    page = save('', '.html', b'<main>recovery</main>')
    src = save('sources', '.json', b'{"src/App.tsx":"export default function App(){return null}"}')
    image = save('images', '.webp', b'RIFF0000WEBPsynthetic')
    shot = save('evidence', '', b'\x89PNG\r\n\x1a\nsynthetic')
    clip = save('evidence', '', b'\x1a\x45\xdf\xa3synthetic')
    pg.sql('proof', sql + f"""
        INSERT INTO projects(name,token_hash) VALUES('rehearsal',decode(repeat('aa',32),'hex'));
        INSERT INTO runs(project_id,status,finished_at,metadata)
          SELECT id,'succeeded',now(),jsonb_build_object('images',jsonb_build_array(jsonb_build_object('digest','{image}'))) FROM projects;
        INSERT INTO snapshots(project_id,digest) SELECT id,'{src}' FROM projects;
        INSERT INTO builds(project_id,run_id,digest,snapshot_id)
          SELECT r.project_id,r.id,'{page}',s.id FROM runs r,snapshots s;
        INSERT INTO review_attempts(project_id,run_id,build_id,digest,report)
          SELECT project_id,run_id,id,digest,jsonb_build_object('buildId',id,'digest',digest,'status','passed',
            'video','{clip}','steps',jsonb_build_array(jsonb_build_object('screenshot','{shot}'))) FROM builds;
        INSERT INTO proof_demo(digest,video) VALUES ('{page}','{clip}');
        INSERT INTO versions(project_id,number,snapshot_id,build_id,acceptance_run_id)
          SELECT project_id,1,snapshot_id,id,run_id FROM builds;
        UPDATE projects SET current_version_id=v.id, published_version_id=v.id,
          publication_key=repeat('a',32), working_build_id=v.build_id FROM versions v;
    """)


def recovery_command(command):
    return subprocess.run(command, check=True, env=TOOLS_ENV, stdout=subprocess.PIPE).stdout


def expect_refusal(command, reason, output):
    result = subprocess.run(command, capture_output=True, env=TOOLS_ENV)
    require(result.returncode and reason.encode() in result.stderr and not output.exists(),
            '演练未能按预期拒绝错误输入。')


def rehearse(root, file):
    pg = Postgres(SimpleNamespace(user='proof', compose=file))
    source = root / 'builds'
    seed(pg, source)
    key = root / 'test.key'
    run(['age-keygen', '-o', str(key)], '请安装 age 和 age-keygen。')
    public = run(['age-keygen', '-y', str(key)], '测试公钥导出失败。').decode().strip()
    backup = root / 'copy.age'
    restored = root / 'recovered'
    common = ['--compose', str(file)]
    save = [sys.executable, 'scripts/backup.py', *common, '--offline', '--builds', str(source),
            '--recipient', public, '--output', str(backup)]
    # A missing file referenced by jsonb metadata must invalidate the backup.
    image = next((source / 'images').iterdir())
    moved = image.rename(root / 'held')
    expect_refusal(save, '缺少数据库引用', backup)
    moved.rename(image)
    digest = recovery_command(save).decode().splitlines()[-1]

    def load(target, identity=key, archive=backup):
        return [sys.executable, 'scripts/restore.py', *common, '--identity', str(identity),
                '--input', str(archive), '--sha256', digest, '--database', 'proof_restore_drill',
                '--builds', str(target)]

    damaged = root / 'damaged.age'
    damaged.write_bytes(backup.read_bytes()[:-1])
    expect_refusal(load(restored, archive=damaged), '密文校验失败', restored)
    other_key = root / 'other.key'
    run(['age-keygen', '-o', str(other_key)], '无法生成第二把测试密钥。')
    expect_refusal(load(restored, identity=other_key), 'age 解密失败', restored)
    result = recovery_command(load(restored))
    for path in source.rglob('*'):
        if path.is_file():
            copy = restored / path.relative_to(source)
            require(copy.read_bytes() == path.read_bytes() and not (copy.stat().st_mode & 0o222),
                    '演练产物内容或只读权限不一致。')
    query = """SELECT count(*) FROM projects p JOIN accepted_versions v
               ON v.id=p.current_version_id AND v.id=p.published_version_id
               WHERE p.name='rehearsal' AND v.number=1 AND p.working_build_id=v.build_id"""
    for db in ('proof', 'proof_restore_drill'):
        require(pg.sql(db, query) == ['1'], '演练版本或发布指针校验失败。')
    # A second restore to the same database must refuse even with a fresh path.
    other = root / 'duplicate'
    expect_refusal(load(other), 'createdb', other)
    print('缺件、损坏密文、错误私钥和同名库均已拒绝。')
    print(result.decode().strip())


def drill():
    os.chdir(ROOT)
    with tempfile.TemporaryDirectory(prefix='proof-drill-') as work:
        root = Path(work)
        file = root / 'compose.yaml'
        project = 'proof-drill-' + secrets.token_hex(12)
        file.write_text(f"""name: {project}
services:
  db:
    image: postgres:17-alpine
    network_mode: none
    tmpfs:
      - /var/lib/postgresql/data
    environment:
      POSTGRES_USER: proof
      POSTGRES_DB: proof
      POSTGRES_HOST_AUTH_METHOD: trust
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -q -U proof -d proof && grep -qx 1 /var/lib/postgresql/data/postmaster.pid"]
      interval: 1s
      timeout: 3s
      retries: 30
""")
        cmd = compose(file)
        print('仅使用临时 Compose 项目 ' + project, flush=True)
        try:
            run([*cmd, 'up', '--pull', 'never', '--wait', '--wait-timeout', '60', 'db'],
                '无法启动隔离演练，请检查 Docker Compose 与本地 postgres:17-alpine 镜像。')
            rehearse(root, file)
        finally:
            run([*cmd, 'down', '--timeout', '5', '--volumes'], '演练容器清理失败，请按上述临时项目名检查。')
    print('PostgreSQL 17 演练通过，已清理临时实例和测试密钥。')


if __name__ == '__main__':
    main(drill)
