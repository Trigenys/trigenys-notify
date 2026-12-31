# WAHA auto-hébergé : les deux instances et leur exposition

Préparation seulement : rien ici ne se déploie tout seul (aucun workflow). L'installation demande un accord explicite.

## Ce que contient ce dossier

| Fichier | Rôle |
|---|---|
| `compose.yaml` | WAHA principal, WAHA bot, tunnel sortant ; images épinglées, sans privilège, plafonds (un conteneur jetable donne d'abord les volumes à l'utilisateur WAHA) |
| `tunnel.config.template.yml` | chemins ouverts, tout le reste en 404 |
| `render-tunnel-config.sh` | remplit le gabarit (aucun secret) |
| `preflight.sh` | contrôles en lecture seule sur le serveur, avant et après démarrage |
| `sessions-backup.sh` | copie à froid et restauration des volumes de session |

Plafonds : 896 Mo par instance WAHA (pics mesurés : 606 et 570 Mo) et 128 Mo pour le tunnel.

## Exposition : tunnel plutôt que proxy entrant

| Critère | Caddy avec filtrage | Cloudflare Tunnel (retenu) |
|---|---|---|
| Ports entrants à ouvrir | 80 et 443 | aucun |
| Certificat | à gérer sur le serveur | géré en bordure |
| Filtre par chemin | oui | oui |
| Filtre par méthode | oui | non : compensé par une clé limitée à une session |
| Filtre d'appelant | clé API seule (les adresses sortantes des Workers sont partagées) | clé API, plus Cloudflare Access sur l'instance bot |
| Dépendance | autorité de certification | compte Cloudflare, déjà utilisé par Notify |
| Coût | gratuit | gratuit |

L'instance par défaut n'envoie pas d'en-têtes Access (`src/core/waha-instances.ts`) : son nom public n'est protégé
que par la clé API et la liste de chemins. Ajouter Access pour elle demande une évolution du Worker, hors de ce dossier.

## Secrets attendus

Posés par l'outil de secrets (AppFactory), jamais saisis à la main, jamais commités. Répertoire `/etc/waha-host`.

| Fichier | Contenu | Droits |
|---|---|---|
| `waha.env` | `WAHA_API_KEY=sha512:<empreinte de la clé admin>`, `WAHA_DASHBOARD_USERNAME`, `WAHA_DASHBOARD_PASSWORD`, `WHATSAPP_SWAGGER_USERNAME`, `WHATSAPP_SWAGGER_PASSWORD` | 600, root |
| `waha-bot.env` | les mêmes variables, valeurs différentes | 600, root |
| `tunnel/credentials.json` | identifiants du tunnel | 400, uid 65532 |
| `tunnel/config.yml` | sortie de `render-tunnel-config.sh` | 440 ou 640, lisible par uid 65532 |

Les cinq variables sont obligatoires : WAHA génère celles qui manquent et les écrit en clair dans ses journaux
(constaté à l'essai local). `preflight.sh` vérifie leur présence sans lire leur valeur.

Clés neuves uniquement : aucune clé ni session antérieure n'est reprise.

**Le Worker ne reçoit jamais la clé admin.** Pour chaque instance, créer après démarrage une clé limitée à une session,
`POST /api/keys` avec ce corps :

```json
{"isAdmin":false,"session":"<session>","isActive":true,
 "actions":{"read":true,"send":true,"control":false,"setting":false,"app":false,"delete":false}}
```

La liste `actions` doit être explicite : avec `null`, WAHA accorde aussi `control`, `setting` et `app`. Ces refus ferment
les `PUT`, `DELETE` et arrêts de session que le filtre par chemin laisse passer. Cette clé devient `WAHA_API_KEY`
(instance par défaut) ou `WAHA_BOT_API_KEY` (bot) côté Worker.

**Blocage connu** : AppFactory n'a pas encore de voie pour poser un fichier secret sur un hôte. Sans elle, pas de déploiement.

## Conditions à remplir avant de déployer

- [ ] Accord explicite de déploiement, hôte choisi.
- [ ] Hôte durci et vérifié : accès administrateur sans root direct, pare-feu (SSH seul), protection contre les essais répétés.
- [ ] Détection et preuves : auditd et Falco actifs, événements sensibles et alertes CrowdSec copiés hors du serveur.
- [ ] Runners CI cloisonnés ou retirés : comptes distincts, ni sudo ni groupe docker (Docker installé = root pour ce groupe).
- [ ] Sauvegarde chiffrée hors serveur en place et restauration essayée.
- [ ] Surveillance de l'hôte active, avec un canal d'alerte qui ne passe pas par ce WAHA.
- [ ] Voie AppFactory de pose des secrets disponible ; tunnel et politique Access créés.
- [ ] Pare-feu du fournisseur vérifié.
- [ ] `preflight.sh before` sans aucun `FAIL`.

## Installation (après accord)

```sh
sudo RUNNER_USERS="<comptes des runners>" sh preflight.sh before
sh render-tunnel-config.sh <id-du-tunnel> <nom-principal> <nom-bot> | sudo tee /etc/waha-host/tunnel/config.yml >/dev/null
sudo docker compose up -d
sudo RUNNER_USERS="<comptes des runners>" sh preflight.sh after
```

Appairage (QR) : transfert de port SSH vers `127.0.0.1:3000` puis `3001`, tableau de bord WAHA. Le tableau de bord
n'est pas routé par le tunnel et les QR ne sont pas écrits dans les journaux.

## Bascule côté Notify

Changement du Worker, dans une autre PR (sa fusion déploie la production) :

1. `WAHA_BASE_URL` = nom principal ; `base_url` de l'instance bot = nom bot.
2. Secrets `WAHA_API_KEY`, `WAHA_BOT_API_KEY` = clés de session ; jeton de service Access pour le bot.
3. Reconfigurer les webhooks des sessions, puis vérifier santé, découverte des groupes et un envoi de test.

## Sauvegarde et retour arrière

- `sudo sh sessions-backup.sh backup <répertoire>` : arrêt court des deux instances, deux archives avec empreinte.
- `sudo sh sessions-backup.sh restore <archive> <volume>` : refuse un volume non vide.
- Retour arrière d'une version : revenir à l'empreinte précédente, `docker compose up -d`, restaurer le volume si le
  format a changé.
- Retrait : `docker compose down` (les volumes restent). Notify retombe sur l'état actuel (WhatsApp hors ligne,
  Telegram continue) ; aucune donnée D1 n'est touchée.
