from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
import duckdb

app = FastAPI()

# React（別ポート）からのアクセスを許可する設定
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

@app.get("/api/test")
def read_data():
    # DuckDBでテスト集計を実行
    result = duckdb.sql("SELECT 42 AS answer, 'DuckDB接続成功！' AS message").fetchall()
    return {"data": [{"answer": r[0], "message": r[1]} for r in result]}
