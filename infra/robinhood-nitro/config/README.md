# Robinhood Chain Nitro config files

Committed copies of Robinhood's published mainnet node configs:

| File | Source |
|------|--------|
| `robinhood-chain-info.json` | [CDN](https://cdn.robinhood.com/assets/generated_assets/hoodchain_docsite/chain-node-configs/robinhood-chain-info.json) |
| `robinhood-genesis.json` | [CDN](https://cdn.robinhood.com/assets/generated_assets/hoodchain_docsite/chain-node-configs/robinhood-genesis.json) |

Re-fetch before first production start if the [official node docs](https://docs.robinhood.com/chain/run-a-full-node/) have changed:

```bash
curl -fsSL -o robinhood-chain-info.json \
  https://cdn.robinhood.com/assets/generated_assets/hoodchain_docsite/chain-node-configs/robinhood-chain-info.json
curl -fsSL -o robinhood-genesis.json \
  https://cdn.robinhood.com/assets/generated_assets/hoodchain_docsite/chain-node-configs/robinhood-genesis.json
```
