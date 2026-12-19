#!/usr/bin/env python3
"""Restore into a brand new proof_restore_* database and a new builds directory."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile

sys.dont_write_bytecode = True
from recovery import (ARTIFACT, DB_NAME, DEFAULT_BUILDS, FOLDERS, HASH, REPOSITORY_ROOT, Postgres, main, parser,
                      regular, require, run, sha256)


def unpack(bundle, tmp):
    # Never extract paths, permissions, links or special files supplied by tar.
    builds = tmp / 'builds'
    builds.mkdir()
    for folder in FOLDERS:
        (builds / folder).mkdir()
    files = set()
    with tarfile.open(bundle, 'r:') as archive:
        for entry in archive:
            name = entry.name
            require(entry.type in (tarfile.REGTYPE, tarfile.AREGTYPE) and not entry.sparse
                    and (name in ('database.dump', 'manifest.json')
                         or (name.startswith('builds/') and ARTIFACT.fullmatch(name[7:]))),
                    '备份内有不允许的文件或路径。')
            require(name != 'manifest.json' or entry.size <= 4096, '清单大小异常。')
            dest = tmp / name
            with archive.extractfile(entry) as source, dest.open('xb') as output:
                shutil.copyfileobj(source, output)
            dest.chmod(0o400)
            if name.startswith('builds/'):
                with dest.open('rb') as stream:
                    require(sha256(stream) == dest.stem, '构建产物校验失败。')
                files.add(name[7:])
    manifest = json.loads((tmp / 'manifest.json').read_bytes())
    with (tmp / 'database.dump').open('rb') as dump:
        require(isinstance(manifest, dict) and manifest.get('format') == 1
                and manifest.get('files') == len(files) and isinstance(manifest.get('counts'), dict)
                and manifest.get('database') == sha256(dump), '备份清单或数据库摘要校验失败。')
    return manifest['counts'], files


def restore():
    cli = parser(__doc__)
    cli.add_argument('--input', required=True, type=Path, help='受信任的 .age 备份')
    cli.add_argument('--sha256', required=True, help='从独立记录取回的密文 SHA-256')
    cli.add_argument('--identity', required=True, type=Path, help='仓库外只允许本人读取的 age 私钥文件')
    cli.add_argument('--database', required=True, help='将新建的 proof_restore_ 开头的数据库')
    cli.add_argument('--builds', required=True, type=Path, help='不存在的新构建目录')
    args = cli.parse_args()
    target = args.database
    require(DB_NAME.fullmatch(target) and re.fullmatch(r'proof_restore_[a-z0-9_]+', target),
            '仅允许新建 proof_restore_ 开头的数据库。')
    require(args.builds.parent.is_dir() and not os.path.lexists(args.builds)
            and not args.builds.resolve().is_relative_to(REPOSITORY_ROOT)
            and not args.builds.resolve().is_relative_to(DEFAULT_BUILDS.resolve()), '请指定全新且独立的构建目录。')
    require(re.fullmatch(HASH, args.sha256), '需要完整的密文 SHA-256。')
    require(not args.identity.resolve().is_relative_to(REPOSITORY_ROOT)
            and regular(args.identity).st_mode & 0o077 == 0, '请将私钥放在仓库外并限制权限。')
    pg = Postgres(args)
    with tempfile.TemporaryDirectory(prefix='proof-restore-') as work:
        tmp = Path(work)
        bundle = tmp / 'bundle.tar'
        regular(args.input)
        with args.input.open('rb') as encrypted:
            require(sha256(encrypted) == args.sha256, '密文校验失败。')
            encrypted.seek(0)
            run(['age', '-d', '-i', str(args.identity.resolve()), '-o', str(bundle)],
                'age 解密失败。', stdin=encrypted)
        counts, files = unpack(bundle, tmp)
        dump = tmp / 'database.dump'
        with dump.open('rb') as stream:
            pg.call('pg_restore', '--list', stdin=stream, stdout=subprocess.DEVNULL)
        # createdb fails if the target already exists. Never clean, drop, or
        # restore into any pre-existing database, even if it appears empty.
        pg.call('createdb', '--maintenance-db=postgres', '--template=template0', target)
        with dump.open('rb') as stream:
            pg.call('pg_restore', '--single-transaction', '--exit-on-error', '--no-owner',
                    '--no-privileges', '--no-tablespaces', '-d', target, stdin=stream)
        require(pg.inventory(target, files) == counts, '恢复后的数据库统计与源库不符。')
        shutil.copytree(tmp / 'builds', args.builds)
        print(f'隔离恢复校验通过。项目 {counts["projects"]} 个，版本 {counts["versions"]} 个，产物 {len(files)} 个。')


if __name__ == '__main__':
    main(restore)
