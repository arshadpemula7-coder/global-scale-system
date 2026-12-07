<<<<<<< HEAD
# Global-Scale System

Plataforma financeira distribuída — Exame Prático de Sistemas Distribuídos e Paralelos (ISUTC).

## Arquitectura

```
Cliente --HTTPS+JWT--> core-api (coordenador 2PC) --HTTPS+JWT(svc)--> shard-eu (BDD, região EU)
                          |  \                                   |-> shard-am (BDD, região AM)
                          |   \                                  \-> shard-af (BDD, região AF - África)
                          |   \--XML/HTTPS--> legacy-bank (Python, banco parceiro)
auth-service (emite JWT RS256)        Todos os nós --> DFS (NFS) /mnt/dfs/audit
```

| Nó | Tecnologia | Porta | Função |
|---|---|---|---|
| auth-service | Node.js | 9444 | Emissor de JWT (única chave privada) |
| core-api | Node.js | 9443 | API REST + coordenador Two-Phase Commit |
| shard-eu / shard-am / shard-af | Node.js + SQLite (WAL) | 9101 / 9102 / 9103 | Fragmentos regionais independentes, coordenados pela Core API (simulação de BDD fragmentada) |
| legacy-bank | **Python** | 9200 | Módulo legado: XML sobre HTTPS |
| nfs-server | NFS v4 | 2049 | Sistema de Ficheiros Distribuído (logs de auditoria) |

Rede Docker `172.28.0.0/24` com IPs fixos (nfs `.10`, auth `.20`, shards `.31/.32/.33`, legacy `.40`, core `.50`); o DNS interno do Docker resolve os nomes (`shard-eu`, `core-api`, ...).

## Requisitos

- Execução local rápida: Node.js >= 22.13, Python 3.10+ com `cryptography`, OpenSSL.
- Execução distribuída: Docker + Docker Compose (Linux; o volume NFS é montado pelo anfitrião).

## Interface web (utilizador e admin)

```bash
node scripts/start-all.js        # arranca os 6 nós (auth, 3 shards, legacy, core) + a interface (Ctrl+C para parar)
```

Abrir **https://localhost:9500** (aceitar o aviso do certificado autoassinado).
Em Docker, a interface é o serviço `web-ui` (mesma porta 9500).

| Utilizador | Palavra-passe | Vista |
|---|---|---|
| ana | ana123 | Cliente (contas EU-001, EU-002): saldos, transferir, histórico |
| carla | carla123 | Cliente (contas AM-001, AM-002) |
| amina | amina123 | Cliente (contas AF-001, AF-002) — região África |
| admin | admin123 | Administração: estado dos nós, invariante da soma, auditoria do DFS, injecção de falhas, todas as contas |

O servidor `web-ui` (BFF) guarda a chave HMAC e reencaminha o JWT do utilizador; o navegador nunca fala directamente com os shards.

## Executar a demonstração (sem Docker)

```bash
pip install cryptography
node scripts/demo.js          # arranca os nós e corre todos os cenários
```

Cenários: (1) transferência entre nós com 2PC, (1b) transferências com o nó de África (EU→AF, AF→AM), (1c) failover com o nó de destino caído, (2) fundos insuficientes, (3) nó de origem caído, (3b) failover encadeado,
(4) coordenador morre após decidir, (5) partição de rede na fase 2, (6) ataques de segurança,
(7) 60 transferências concorrentes, (8) invariante de conservação, (9) ficheiros no DFS.
A saída de referência está em `evidence/demo_output.txt`.

## Executar em Docker (ambiente distribuído)

```bash
docker compose up --build -d
docker compose ps
```

Derrubar um nó em tempo real (demonstração ao docente):

```bash
docker stop gs-shard-af                 # nó da BD de África cai (ou gs-shard-am / gs-shard-eu)
docker start gs-shard-af                # volta; as transacções pendentes são concluídas
```

## Utilização manual da API

```bash
# 1. Login (devolve JWT RS256)
curl --cacert certs/ca.crt -X POST https://localhost:9444/login \
  -H 'Content-Type: application/json' -d '{"username":"ana","password":"ana123"}'

# 2. Transferência: o campo "hmac" = HMAC-SHA256(chave, "txid|from|to|amount_cents|currency")
#    (ver mkTx() em scripts/demo.js)
curl --cacert certs/ca.crt -X POST https://localhost:9443/transfers \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"txid":"...","from":"EU-001","to":"AM-001","amount_cents":10000,"currency":"USD","hmac":"..."}'

# 3. Consultar saldo / estado
curl --cacert certs/ca.crt -H "Authorization: Bearer $TOKEN" https://localhost:9443/accounts/EU-001
```

Utilizadores de demonstração: `ana/ana123` (EU-001, EU-002), `carla/carla123` (AM-001, AM-002), `amina/amina123` (AF-001, AF-002), `admin/admin123`.

## Melhorias aplicadas e garantias

- **Autorização de consulta:** `GET /transfers/:id` só permite ao cliente consultar uma transferência em que uma das suas contas participa; o administrador mantém acesso global.
- **Idempotência de ponta a ponta:** a interface envia `Idempotency-Key`; em caso de timeout, a chave permanece na sessão e a repetição usa o mesmo TxId. O Core API rejeita reutilização da mesma chave com conteúdo diferente (`409 idempotency_key_conflict`).
- **Liquidação do legado:** o Core API reprocessa periodicamente liquidações `PENDING`. O banco Python mantém um registo SQLite persistente com `TxId` único, evitando liquidação duplicada em reentregas e rejeitando conteúdo diferente para o mesmo TxId.
- **Isolamento da chave JWT:** só o `auth-service` recebe `jwt_private.pem`; os outros serviços recebem apenas `jwt_public.pem`. A chave privada da CA não é montada nos contentores nem deve ser versionada.
- **Validação monetária na BFF:** contas são validadas, montantes devem ser positivos e representáveis em cêntimos inteiros seguros.
- **Limite da BDD:** os três shards usam SQLite independente com fragmentação horizontal feita pela aplicação. Isto demonstra distribuição por nós e 2PC, mas não equivale a replicação/consenso nativo de um cluster PostgreSQL/Cassandra/MongoDB. O relatório deve identificar honestamente esta opção como protótipo/simulação, conforme permitido pelo enunciado.

## Demonstração adicional do DFS/NFS

Com o perfil NFS activo, executar:

```bash
docker compose up --build -d
docker compose ps
docker exec gs-core sh -lc 'mount | grep /mnt/dfs; echo core-$(date +%s) > /mnt/dfs/audit/prova-nfs.txt'
docker exec gs-shard-af sh -lc 'cat /mnt/dfs/audit/prova-nfs.txt'
docker exec gs-web sh -lc 'ls -l /mnt/dfs/audit'
```

A prova deve mostrar que um ficheiro escrito no `core-api` é lido pelo `shard-af`, através do mesmo ponto de montagem. Guardar capturas dos comandos e do resultado. Se for usada a variante `docker-compose.nonfs.yml`, declarar no relatório que se trata de volume Docker partilhado e não de NFS real.

## Análise teórica OMA / OMG (para o relatório)

A Object Management Architecture (OMA), proposta pela OMG, organizava sistemas distribuídos em torno de objectos interoperáveis. O Object Request Broker (ORB), associado ao CORBA, fazia a mediação entre cliente e objecto servidor, escondendo detalhes de localização, linguagem e transporte. Os serviços comuns de objectos forneciam capacidades transversais, como naming, segurança e transacções.

No protótipo Global-Scale, a Core API e os serviços regionais cumprem um papel arquitectural semelhante ao de componentes distribuídos acessíveis por interfaces explícitas. O REST/JSON substitui, neste caso, a invocação remota de objectos por recursos e operações HTTP; o serviço legado Python demonstra interoperabilidade entre linguagens através de XML. TLS, JWT, auditoria e o coordenador 2PC implementam preocupações transversais que, numa arquitectura OMA, seriam apoiadas por serviços comuns.

A semelhança é conceptual, não uma implementação CORBA: este projecto **não utiliza ORB, IDL, IIOP nem serviços CORBA**. A influência da OMA está na separação entre interfaces, implementação, localização dos componentes e serviços de infraestrutura. REST/gRPC e microsserviços adoptam princípios de interoperabilidade e desacoplamento, mas usam protocolos e modelos mais leves e orientados a serviços.

## Segurança — notas

- Os certificados e chaves em `certs/` são **autoassinados e apenas para o protótipo**. Regenerar para qualquer outro uso (comandos OpenSSL no relatório, secção 7).
- Apenas `auth-service` recebe `certs/jwt_private.pem`; todos os validadores recebem somente `certs/jwt_public.pem`.
- Não montar nem versionar `certs/ca.key`. Se a chave da CA já foi partilhada publicamente, deve ser considerada comprometida e substituída.
- Em produção: segredos em cofre (Vault/KMS), mTLS entre nós, rotação de chaves (JWKS) e BD com TLS e cifragem em repouso.

## Estrutura

```
lib/common.js          TLS, JWT RS256, HMAC/SHA-256, cliente HTTPS, auditoria no DFS
auth-service/          emissor de tokens
web-ui/                interface web (utilizador + admin) e servidor BFF
core-api/              API REST + coordenador 2PC (log durável + recuperação)
shard-node/            nó de BD fragmentada (participante 2PC)
legacy-bank/           banco parceiro em Python (XML)
scripts/demo.js        demonstração laboratorial automática
docker-compose.yml     ambiente distribuído (rede, NFS, nós)
evidence/              saída real da demonstração
```

## Adicionar uma nova região (como se fez com África)

1. `shard-node/server.js`: acrescentar a região em `SEED` e `DEFAULT_PORT`.
2. `core-api/server.js` e `web-ui/server.js`: acrescentar a URL do shard (`SHARD_XX_URL`); o prefixo da conta (`AF-001`) escolhe o shard.
3. `certs/server.crt`: reemitir com `DNS:shard-xx` nos SAN (a CA não muda).
4. `docker-compose.yml`: novo serviço (IP fixo, volume próprio) + `SHARD_XX_URL` no `core-api` e `web-ui`.
5. Invariante de conservação: somar o saldo inicial da nova região (agora 3600.00 = 2600.00 + 1000.00 de África).

## Failover do nó de destino

Se o nó que **recebe** a transferência está caído, a transferência **não aborta**: o crédito segue para outro nó disponível.

| Passo | O que acontece |
|---|---|
| PREPARE | A perna de crédito não obtém resposta do nó dono (`AF-002` → shard-af). O coordenador grava a rota em `coord_route` e tenta os outros shards, por ordem, até um votar YES (**substituto**). |
| COMMIT | O substituto passa o crédito a `HELD` (tabela `held_credits`). O cliente recebe `201` com `rerouted_to`. |
| Recuperação | De 2 em 2 s o coordenador tenta entregar: credita o nó dono (`txid~fwd`, idempotente) e só depois manda o substituto libertar (`/release`). Se falhar a meio, repete sem duplicar. |

Regras de segurança:
- **Débito nunca faz failover**: só o nó dono da conta pode reservar/debitar. Se o nó de **origem** cai, a transferência aborta.
- O invariante de conservação inclui os créditos retidos (`total_held`), por isso a soma continua a ser 3600.00 durante o failover; o painel admin mostra-os como "em trânsito".
- Enquanto o crédito está retido, o saldo da conta destino ainda não o reflecte (o nó dono está em baixo, a conta está indisponível).
- Limitação conhecida: se **todos** os nós de crédito estiverem inacessíveis, a transferência aborta como antes.

## Problemas no Docker: `failed to mount local volume ... connection refused`

O volume `dfs-audit` é um NFS montado pelo **daemon do Docker** contra o contentor `gs-nfs` (`172.28.0.10:2049`). Esse erro significa que ninguém estava a ouvir no 2049.

1. O `docker-compose.yml` já espera pelo healthcheck do `nfs-server` antes de arrancar os nós. Limpar o volume antigo (criado com a configuração falhada) e repetir:
   ```bash
   docker compose down -v
   docker compose up --build -d
   ```
2. Se continuar a falhar, ver porquê: `docker logs gs-nfs`. Se aparecer algo sobre `nfsd`/módulos do kernel, o kernel do Docker (p.ex. WSL2 / Docker Desktop) não tem servidor NFS. Usar então o DFS como volume partilhado, sem NFS:
   ```bash
   docker compose down -v
   docker compose -f docker-compose.yml -f docker-compose.nonfs.yml up --build -d
   ```
   Todos os nós continuam a escrever no mesmo `/mnt/dfs/audit` partilhado; só deixa de ser sobre NFS. Com NFS real é preciso um anfitrião Linux (o enunciado/relatório deve indicar qual das duas variantes foi usada).
=======
# global-scale-system
Sistema Financeiro Distribuído com Replicação, Two-Phase Commit e Failover Automático.
>>>>>>> da01d871acdc9812e54e6c2625d039987c6e21ce
