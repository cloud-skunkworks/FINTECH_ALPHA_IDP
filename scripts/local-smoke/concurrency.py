import asyncio, time, statistics, boto3, httpx
N = 50
async def main():
    async with httpx.AsyncClient(base_url="http://127.0.0.1:8000", headers={"Authorization": "Bearer smoke"}, timeout=30) as c:
        async def one(i):
            t = time.perf_counter()
            r = await c.post("/v1/provision", json={"service_name": f"load-svc-{i:03d}", "environment": "dev",
                "template_id": "eks-microservice", "owner_team": "load-team", "cost_centre": "CC-9999"})
            return r.status_code, r.json().get("job_id"), (time.perf_counter() - t) * 1000
        t0 = time.perf_counter()
        res = await asyncio.gather(*(one(i) for i in range(N)))
        wall = time.perf_counter() - t0
    codes = [r[0] for r in res]; ids = {r[1] for r in res}; lat = sorted(r[2] for r in res)
    await asyncio.sleep(2)
    ddb = boto3.client("dynamodb", region_name="us-east-1", endpoint_url="http://127.0.0.1:5000")
    items = ddb.scan(TableName="idp-provision-jobs-dev", ProjectionExpression="job_id")["Items"]
    persisted = ids & {i["job_id"]["S"] for i in items}
    print(f"requests={N} 202s={codes.count(202)} 5xx={sum(c >= 500 for c in codes)} unique_ids={len(ids)} persisted={len(persisted)}")
    print(f"wall={wall:.2f}s p50={statistics.median(lat):.0f}ms p95={lat[int(0.95*N)-1]:.0f}ms (1 uvicorn worker, local moto)")
    assert codes.count(202) == N and len(ids) == N and len(persisted) == N
asyncio.run(main())
