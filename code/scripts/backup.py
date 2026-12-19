#!/usr/bin/env python3
"""Take a paired, encrypted snapshot after stopping all Proof writers."""
import json
import os
import re
from pathlib import Path
import sys
import tarfile
import tempfile

sys.dont_write_bytecode = True
from recovery import (DB_NAME, DEFAULT_BUILDS, REPOSITORY_ROOT, Postgres, add_builds, add_file, main, parser,
                      require, run, sha256)


def backup():
    cli = parser(__doc__)
    cli.add_argument('--database', default='proof')
    cli.add_argument('--builds', type=Path, default=DEFAULT_BUILDS)
    cli.add_argument('--recipient', required=True, help='age X25519 公钥')
    cli.add_argument('--output', required=True, type=Path, help='仓库外新的 .age 文件')
    cli.add_argument('--offline', action='store_true', required=True, help='确认已停止所有写入')
    args = cli.parse_args()
    require(DB_NAME.fullmatch(args.database), '数据库名无效。')
    require(re.fullmatch(r'age1[a-z0-9]{58}', args.recipient), '请提供 age X25519 公钥。')
    out = args.output
    require(out.suffix == '.age' and not os.path.lexists(out)
            and not out.resolve().is_relative_to(REPOSITORY_ROOT)
            and not out.resolve().is_relative_to(args.builds.resolve()), '请指定仓库和构建目录外的新 .age 文件。')
    pg = Postgres(args)
    with tempfile.TemporaryDirectory(prefix='proof-backup-') as work:
        tmp = Path(work)
        dump = tmp / 'database.dump'
        with dump.open('xb') as stream:
            pg.call('pg_dump', '-Fc', '--no-owner', '--no-privileges', '-d', args.database, stdout=stream)
        with tarfile.open(tmp / 'bundle.tar', 'w') as archive:
            dump_hash = add_file(archive, dump, 'database.dump')
            dump.unlink()
            files = add_builds(archive, args.builds)
            summary = pg.inventory(args.database, files)
            manifest = dict(format=1, database=dump_hash, counts=summary, files=len(files))
            metadata = tmp / 'manifest.json'
            metadata.write_text(json.dumps(manifest))
            add_file(archive, metadata, 'manifest.json')
        # Only ciphertext reaches the external storage. Publish without overwriting.
        with tempfile.NamedTemporaryFile(dir=out.parent, prefix='.proof-') as encrypted:
            run(['age', '-r', args.recipient, str(tmp / 'bundle.tar')], 'age 加密失败。', stdout=encrypted)
            os.fsync(encrypted.fileno())
            encrypted.seek(0)
            checksum = sha256(encrypted)
            os.link(encrypted.name, out)
        print('备份已加密。请将以下密文 SHA-256 存入独立、可信的记录。')
        print(checksum)


if __name__ == '__main__':
    main(backup)
