"""スラッシュコマンドの登録と、Interactions の送り先の設定。

    python3 scripts/register_commands.py --env ../../back/.env              # コマンドだけ登録
    python3 scripts/register_commands.py --env ../../back/.env --set-url    # 送り先も Worker に切り替える

--set-url を実行した時点で、コマンドとボタンは旧 Bot ではなく Worker に届くようになる。
"""

import argparse
import json
import urllib.error
import urllib.request
from pathlib import Path

URL = "https://entrepreneur.nuestar.app/discord/interactions"


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--env", required=True)
    p.add_argument("--set-url", action="store_true")
    a = p.parse_args()
    env = {}
    for line in Path(a.env).read_text().splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            k, v = line.split("=", 1)
            env[k.strip()] = v.strip().strip("\"'")

    def call(method: str, path: str, body=None):
        req = urllib.request.Request(
            f"https://discord.com/api/v10{path}",
            data=json.dumps(body).encode() if body is not None else None,
            method=method,
            headers={
                "Authorization": f"Bot {env['DISCORD_BOT_TOKEN']}",
                "Content-Type": "application/json",
                "User-Agent": "DiscordBot (https://discord.com, 1.0)",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as res:
                return json.loads(res.read())
        except urllib.error.HTTPError as e:
            raise SystemExit(f"{method} {path}: HTTP {e.code} {e.read().decode()[:500]}") from e

    commands = json.loads((Path(__file__).parent.parent / "src/bot/commands.json").read_text())
    app = call("GET", "/applications/@me")
    if a.set_url:
        # 保存時に Discord が PING と不正な署名を送って検証する
        call("PATCH", "/applications/@me", {"interactions_endpoint_url": URL})
        print("Interactions の送り先を設定しました:", URL)
    done = call("PUT", f"/applications/{app['id']}/guilds/{env['DISCORD_GUILD_ID']}/commands", commands)
    print("登録したコマンド:", ", ".join("/" + c["name"] for c in done))


if __name__ == "__main__":
    main()
