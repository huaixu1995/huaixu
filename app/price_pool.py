"""人工审核价格池：同商品跨平台共池，事务内最多三个不同有效价。"""
from __future__ import annotations

import hashlib
import json
import unicodedata
import uuid
from urllib.parse import urlsplit, urlunsplit, parse_qsl, urlencode

from .database import connect
from .services import now_iso

SCHEMA = """
CREATE TABLE price_pools (pool_key TEXT PRIMARY KEY, created_at TEXT NOT NULL);
CREATE TABLE price_pool_members (
  product_id INTEGER PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  pool_key TEXT NOT NULL REFERENCES price_pools(pool_key));
CREATE TABLE price_pool_entries (
  id TEXT PRIMARY KEY, pool_key TEXT NOT NULL REFERENCES price_pools(pool_key),
  price_cents INTEGER NOT NULL CHECK(price_cents > 0), source_url TEXT NOT NULL,
  source_platform TEXT NOT NULL, reviewed_at TEXT NOT NULL, review_id TEXT NOT NULL,
  action_key TEXT NOT NULL, UNIQUE(pool_key, price_cents));
CREATE TABLE price_pool_actions (
  action_key TEXT PRIMARY KEY, pool_key TEXT NOT NULL, action TEXT NOT NULL,
  source_url TEXT NOT NULL DEFAULT '', result_json TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX price_pool_approved_link ON price_pool_actions(pool_key, source_url)
  WHERE action = 'APPROVE';
CREATE TRIGGER price_pool_limit BEFORE INSERT ON price_pool_entries
  WHEN (SELECT count(*) FROM price_pool_entries WHERE pool_key = NEW.pool_key) >= 3
  BEGIN SELECT RAISE(ABORT, '价格池最多三条'); END;
"""

def stable_url(value):
    parsed = urlsplit(str(value or '').strip())
    if parsed.scheme not in ('http', 'https') or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError('必须保留有效商品链接')
    identifiers = [(k, v) for k, v in parse_qsl(parsed.query) if k in ('goods_id', 'item_id', 'id') and v]
    return urlunsplit((parsed.scheme, parsed.netloc.lower(), parsed.path, urlencode(identifiers), ''))

def identity_key(product):
    # 严格档案身份，不做模糊合并；平台不参与商品身份。
    fields = [unicodedata.normalize('NFKC', str(product[key] or '')).strip().casefold()
              for key in ('name', 'brand', 'version')]
    return hashlib.sha256(json.dumps(fields, ensure_ascii=False).encode()).hexdigest()

def pool_snapshot(connection, key):
    entries = [dict(row) for row in connection.execute(
        'SELECT * FROM price_pool_entries WHERE pool_key=? ORDER BY price_cents,id', (key,))]
    return {'managed': connection.execute('SELECT 1 FROM price_pools WHERE pool_key=?', (key,)).fetchone() is not None,
            'entries': entries, 'formal_price_cents': entries[0]['price_cents'] if entries else None,
            'status': 'VALID' if entries else 'EMPTY', 'pool_key': key}

class PricePoolMixin:
    def get_price_pool(self, product_id):
        with connect(self.database_path) as connection:
            product = connection.execute('SELECT * FROM products WHERE id=? AND archived_at IS NULL', (product_id,)).fetchone()
            if not product:
                raise ValueError('商品不存在')
            member = connection.execute('SELECT pool_key FROM price_pool_members WHERE product_id=?', (product_id,)).fetchone()
            return pool_snapshot(connection, member['pool_key'] if member else identity_key(product))

    def price_pool_action(self, data):
        action = str(data.get('action', '')).upper()
        key = str(data.get('action_key', '')).strip()
        if action not in ('APPROVE', 'EDIT', 'DELETE') or not key or data.get('confirmed_by_user') is not True:
            raise ValueError('价格池操作必须来自明确人工动作并携带幂等标识')
        price = data.get('price_cents')
        if action != 'DELETE' and (type(price) is not int or price <= 0 or price > 100000000):
            raise ValueError('价格须为有效正整数分')
        source = stable_url(data.get('source_url')) if action == 'APPROVE' else ''
        if action == 'APPROVE' and not data.get('review_id'):
            raise ValueError('必须关联人工审核')
        with connect(self.database_path) as connection:
            connection.execute('BEGIN IMMEDIATE')
            product = connection.execute('SELECT * FROM products WHERE id=? AND archived_at IS NULL',
                                         (int(data.get('product_id') or 0),)).fetchone()
            if not product:
                raise ValueError('商品不存在')
            member = connection.execute('SELECT pool_key FROM price_pool_members WHERE product_id=?', (product['id'],)).fetchone()
            pool_key = member['pool_key'] if member else identity_key(product)
            prior = connection.execute('SELECT * FROM price_pool_actions WHERE action_key=?', (key,)).fetchone()
            if prior:
                if prior['pool_key'] != pool_key or prior['action'] != action:
                    raise ValueError('重复操作标识与原动作不一致')
                return {**json.loads(prior['result_json']), 'repeated': True}
            # 同一动作由 action_key 幂等；新审核轮次允许同一链接出现新价格。
            timestamp = now_iso()
            connection.execute('INSERT OR IGNORE INTO price_pools VALUES (?,?)', (pool_key, timestamp))
            # 同身份档案加入同一池；不同平台不会产生第二个池。
            for sibling in connection.execute('SELECT * FROM products WHERE archived_at IS NULL').fetchall():
                if identity_key(sibling) == identity_key(product):
                    connection.execute('INSERT OR IGNORE INTO price_pool_members VALUES (?,?)', (sibling['id'], pool_key))
            before = pool_snapshot(connection, pool_key)
            entry_id = str(data.get('entry_id') or '')
            replaced = None
            outcome = 'ADDED'
            if action == 'APPROVE':
                previous_source = next((entry for entry in before['entries'] if entry['source_url'] == source), None)
                same = next((entry for entry in before['entries'] if entry['price_cents'] == price), None)
                if previous_source and previous_source['price_cents'] != price:
                    if same:
                        connection.execute('DELETE FROM price_pool_entries WHERE id=?', (previous_source['id'],))
                        outcome = 'MERGED_SOURCE_PRICE'
                    else:
                        connection.execute('''UPDATE price_pool_entries SET price_cents=?,source_platform=?,
                            reviewed_at=?,review_id=?,action_key=? WHERE id=?''',
                            (price, str(data.get('source_platform') or ''), timestamp,
                             str(data['review_id']), key, previous_source['id']))
                        entry_id = previous_source['id']
                        outcome = 'UPDATED_SOURCE'
                elif same:
                    outcome = 'DUPLICATE_PRICE'
                elif len(before['entries']) == 3 and price >= before['entries'][-1]['price_cents']:
                    outcome = 'HIGHER_PRICE'
                else:
                    if len(before['entries']) == 3:
                        replaced = before['entries'][-1]
                        connection.execute('DELETE FROM price_pool_entries WHERE id=?', (replaced['id'],))
                        outcome = 'REPLACED_HIGHEST'
                    entry_id = uuid.uuid4().hex
                    connection.execute('INSERT INTO price_pool_entries VALUES (?,?,?,?,?,?,?,?)',
                                       (entry_id, pool_key, price, source, str(data.get('source_platform') or ''), timestamp, str(data['review_id']), key))
            else:
                entry = next((entry for entry in before['entries'] if entry['id'] == entry_id), None)
                if not entry:
                    raise ValueError('价格已删除或不属于本商品')
                if action == 'DELETE':
                    connection.execute('DELETE FROM price_pool_entries WHERE id=? AND pool_key=?', (entry_id, pool_key))
                    outcome = 'DELETED'
                else:
                    if any(other['id'] != entry_id and other['price_cents'] == price for other in before['entries']):
                        raise ValueError('池内已有相同价格，请直接删除重复项')
                    connection.execute('UPDATE price_pool_entries SET price_cents=?,reviewed_at=?,action_key=? WHERE id=?',
                                       (price, timestamp, key, entry_id))
                    outcome = 'EDITED'
            after = pool_snapshot(connection, pool_key)
            # 历史只追加；空池的现价由显式 EMPTY 状态提供，不回退旧历史。
            record_ids = []
            if after['formal_price_cents'] is not None and after['formal_price_cents'] != before['formal_price_cents']:
                lowest = after['entries'][0]
                for member in connection.execute('SELECT product_id FROM price_pool_members WHERE pool_key=?', (pool_key,)).fetchall():
                    record_ids.append(self._insert_price_record(connection, member['product_id'], {
                        'price_cents': lowest['price_cents'], 'source_url': lowest['source_url'],
                        'source_platform': lowest['source_platform'], 'note': f'人工价格池 {action}；动作 {key}',
                    }))
            result = {**after, 'outcome': outcome, 'before': before, 'replaced': replaced,
                      'entry_id': entry_id, 'action_key': key, 'price_record_ids': record_ids}
            connection.execute('INSERT INTO price_pool_actions VALUES (?,?,?,?,?,?)',
                               (key, pool_key, action, source, json.dumps(result, ensure_ascii=False), timestamp))
        self._after_write()
        return result
