import tempfile
import unittest
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor

from app.database import migrate, connect
from app.repository import Repository


class PricePoolTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / 'isolated.sqlite3'
        migrate(self.path)
        self.repo = Repository(self.path, auto_backup=False)
        self.product = self.repo.create_product({'name': '夹具商品', 'brand': '夹具品牌', 'version': '标准版'})

    def tearDown(self):
        self.temp.cleanup()

    def approve(self, price, key=None, product=None, platform='PINDUODUO', url=None):
        key = key or str(price)
        return self.repo.price_pool_action({'action': 'APPROVE', 'confirmed_by_user': True,
            'product_id': product or self.product, 'action_key': key, 'review_id': 'review-' + key,
            'price_cents': price, 'source_platform': platform,
            'source_url': url or 'https://mobile.yangkeduo.com/goods.html?goods_id=' + key})

    def mutate(self, action, entry, key, price=None):
        return self.repo.price_pool_action({'action': action, 'confirmed_by_user': True,
            'product_id': self.product, 'action_key': key, 'entry_id': entry, 'price_cents': price})

    def test_limit_replace_duplicate_and_high_price(self):
        for price in [30000, 20000, 25000]:
            self.approve(price)
        self.assertEqual(self.approve(35000)['outcome'], 'HIGHER_PRICE')
        self.assertEqual(self.approve(20000, 'duplicate')['outcome'], 'DUPLICATE_PRICE')
        result = self.approve(15000)
        self.assertEqual(result['outcome'], 'REPLACED_HIGHEST')
        self.assertEqual(result['replaced']['price_cents'], 30000)
        self.assertEqual([e['price_cents'] for e in result['entries']], [15000, 20000, 25000])
        self.assertEqual(result['formal_price_cents'], 15000)

    def test_edit_delete_recalculate_empty_and_audit(self):
        low = self.approve(10000)['entry_id']
        high = self.approve(20000)['entry_id']
        self.assertEqual(self.mutate('EDIT', low, 'edit', 25000)['formal_price_cents'], 20000)
        with self.assertRaises(ValueError):
            self.mutate('EDIT', low, 'duplicate-edit', 20000)
        self.assertEqual(self.mutate('DELETE', high, 'delete1')['formal_price_cents'], 25000)
        empty = self.mutate('DELETE', low, 'delete2')
        self.assertEqual(empty['status'], 'EMPTY')
        self.assertIsNone(self.repo.get_price_pool(self.product)['formal_price_cents'])
        self.assertTrue(self.mutate('DELETE', low, 'delete2')['repeated'])
        # 旧通过重试不能复活已删除的价。
        self.approve(10000)
        self.assertEqual(self.repo.get_price_pool(self.product)['entries'], [])
        with connect(self.path) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM price_pool_actions').fetchone()[0], 5)

    def test_cross_platform_same_product_and_identity_boundary(self):
        other = self.repo.create_product({'name': '夹具商品', 'brand': '夹具品牌', 'version': '标准版', 'source_platform': '淘宝'})
        self.approve(20000)
        self.approve(10000, 'tb', product=other, platform='TAOBAO')
        self.assertEqual(self.repo.get_price_pool(other)['formal_price_cents'], 10000)
        self.assertEqual(len(self.repo.get_price_pool(self.product)['entries']), 2)
        separate = self.repo.create_product({'name': '夹具商品', 'brand': '另一品牌', 'version': '标准版'})
        self.assertFalse(self.repo.get_price_pool(separate)['managed'])

    def test_concurrent_cap_idempotency_and_same_link(self):
        with ThreadPoolExecutor(max_workers=6) as workers:
            list(workers.map(lambda value: self.approve(value * 100, str(value)), range(100, 110)))
        pool = self.repo.get_price_pool(self.product)
        self.assertEqual([e['price_cents'] for e in pool['entries']], [10000, 10100, 10200])
        with ThreadPoolExecutor(max_workers=5) as workers:
            results = list(workers.map(lambda _: self.approve(5000, 'same'), range(5)))
        self.assertEqual(sum(not r.get('repeated', False) for r in results), 1)
        again = self.approve(4000, 'new-key', url='https://mobile.yangkeduo.com/goods.html?goods_id=same&tracking=1')
        self.assertEqual(again['outcome'], 'UPDATED_SOURCE')
        self.assertEqual(self.repo.get_price_pool(self.product)['formal_price_cents'], 4000)

    def test_same_link_new_review_can_update_price_but_retry_cannot(self):
        source = 'https://mobile.yangkeduo.com/goods.html?goods_id=repeat'
        first = self.approve(20000, 'first-run', url=source)
        later = self.approve(15000, 'second-run', url=source)
        self.assertEqual(first['outcome'], 'ADDED')
        self.assertEqual(later['outcome'], 'UPDATED_SOURCE')
        self.assertEqual(self.repo.get_price_pool(self.product)['formal_price_cents'], 15000)
        self.assertEqual(len(self.repo.get_price_pool(self.product)['entries']), 1)
        self.assertTrue(self.approve(15000, 'second-run', url=source)['repeated'])

    def test_existing_unique_link_index_migrates_without_losing_prices(self):
        source = 'https://mobile.yangkeduo.com/goods.html?goods_id=migrate'
        self.approve(20000, 'before-migration', url=source)
        with connect(self.path) as db:
            db.execute('DROP INDEX price_pool_approved_link')
            db.execute("CREATE UNIQUE INDEX price_pool_review_link_once ON price_pool_actions(pool_key, source_url) WHERE action='APPROVE'")
            db.execute('DELETE FROM schema_migrations WHERE version=11')
        self.assertEqual(migrate(self.path), [11])
        self.assertEqual(self.approve(15000, 'after-migration', url=source)['outcome'], 'UPDATED_SOURCE')
        self.assertEqual(self.repo.get_price_pool(self.product)['formal_price_cents'], 15000)

    def test_managed_product_identity_change_requires_manual_resolution(self):
        self.approve(20000, 'first-run')
        with self.assertRaisesRegex(ValueError, '价格池'):
            self.repo.update_product(self.product, {'name': '另一商品', 'brand': '夹具品牌', 'version': '标准版'})
        self.assertEqual(self.repo.get_product(self.product)['name'], '夹具商品')

    def test_requires_explicit_human_and_positive_integer(self):
        with self.assertRaises(ValueError):
            self.repo.price_pool_action({'action': 'APPROVE', 'action_key': 'auto', 'price_cents': 100})
        for price in [-1, 0, 1.2, True]:
            with self.assertRaises(ValueError):
                self.approve(price, 'invalid')


if __name__ == '__main__':
    unittest.main()
