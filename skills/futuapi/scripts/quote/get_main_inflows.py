#!/usr/bin/env python3
"""批量读取主力净流入。

主力净流入 = 特大单净额 + 大单净额，来自富途资金分布。
一次连接查完全部代码，单只失败不影响其余代码。

用法：python get_main_inflows.py US.AAPL HK.00700
"""
import json
import sys
import os as _os

sys.path.insert(0, _os.path.normpath(_os.path.join(_os.path.dirname(_os.path.abspath(__file__)), "..")))
from common import create_quote_context, safe_close, safe_get, safe_float


def main_inflow(row):
    super_in = safe_float(safe_get(row, "capital_in_super", default=0))
    super_out = safe_float(safe_get(row, "capital_out_super", default=0))
    big_in = safe_float(safe_get(row, "capital_in_big", default=0))
    big_out = safe_float(safe_get(row, "capital_out_big", default=0))
    return (super_in - super_out) + (big_in - big_out)


def main():
    codes = [code.strip() for code in sys.argv[1:] if code.strip() and not code.startswith("-")]
    flows = []
    ctx = None
    try:
        if codes:
            ctx = create_quote_context()
        for code in codes:
            try:
                ret, data = ctx.get_capital_distribution(code)
                if ret != 0 or data is None or len(data) == 0:
                    flows.append({"code": code, "mainInFlow": None, "error": str(data)})
                    continue
                row = data.iloc[0] if hasattr(data, "iloc") else data
                flows.append({"code": code, "mainInFlow": main_inflow(row)})
            except Exception as error:
                flows.append({"code": code, "mainInFlow": None, "error": str(error)})
    except Exception as error:
        print(json.dumps({"error": str(error), "flows": flows}, ensure_ascii=False))
        sys.exit(1)
    finally:
        safe_close(ctx)
    print(json.dumps({"flows": flows}, ensure_ascii=False))


if __name__ == "__main__":
    main()
