from __future__ import annotations

import io
import unittest
import zipfile

from app.spreadsheet_import import match_product, read_table


class SpreadsheetImportTests(unittest.TestCase):
    def test_csv_headers_are_recognized(self) -> None:
        data = "商品名称,当前价格,记录时间,平台,备注\nINART Batman,5200,2026-08-25 10:30,淘宝,低价减少\n".encode(
            "utf-8-sig"
        )
        rows = read_table("prices.csv", data)
        self.assertEqual(rows[0]["product_name"], "INART Batman")
        self.assertEqual(rows[0]["price"], "5200")
        self.assertEqual(rows[0]["source_platform"], "淘宝")

    def test_xlsx_first_sheet_is_read(self) -> None:
        output = io.BytesIO()
        with zipfile.ZipFile(output, "w") as archive:
            archive.writestr(
                "xl/workbook.xml",
                '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>',
            )
            archive.writestr(
                "xl/_rels/workbook.xml.rels",
                '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet"/></Relationships>',
            )
            archive.writestr(
                "xl/worksheets/sheet1.xml",
                '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>产品名称</t></is></c><c r="B1" t="inlineStr"><is><t>售价</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>测试手办</t></is></c><c r="B2"><v>899</v></c></row></sheetData></worksheet>',
            )
        rows = read_table("prices.xlsx", output.getvalue())
        self.assertEqual(rows[0]["product_name"], "测试手办")
        self.assertEqual(rows[0]["price"], "899")

    def test_product_matching_uses_name_and_keywords(self) -> None:
        products = [
            {
                "id": 1,
                "name": "INART Batman 1/6 BvS",
                "brand": "INART",
                "ip_name": "DC",
                "character_name": "Batman",
                "version": "BvS",
                "primary_terms": "INART Batman BvS 1/6",
                "extended_terms": "蝙蝠侠 DC",
            },
            {"id": 2, "name": "万代 龙珠 孙悟空", "brand": "万代", "ip_name": "龙珠"},
        ]
        product, score, reason = match_product(
            {"product_name": "INART Batman 1/6 BvS 收藏手办"}, products
        )
        self.assertEqual(product["id"], 1)
        self.assertGreaterEqual(score, 0.9)
        self.assertTrue(reason)


if __name__ == "__main__":
    unittest.main()
