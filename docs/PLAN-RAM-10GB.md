# Plan « RAM ≤ 10 Go » — VIctory LITE

**Statut :** proposition de travail (v1) · **Date :** 2026-11-29
**Périmètre :** VIctory LITE v5.3 (`f702b80`) et ses descendances, cible **Windows x64, 16 Go de RAM, 4–8 Go de VRAM**.
**Objectif :** ramener le processus sous **10 Go de RAM** en régime stable (et ≤ 10,5 Go en pointe de chargement), sans perdre plus de 10 % de FPS par rapport à la v5.3.
**Avertissement :** ce dépôt ne contient aucun fichier de jeu. Tout ce qui suit suppose un dump que vous avez obtenu légalement. Les chiffres marqués *(mesuré)* viennent de nos logs, des rapports d'issues de ce dépôt ou des README des projets cités ; ceux marqués *(estim.)* sont des projections à valider en A/B.

---

## 0. En une page (TL;DR)

GTA VI sur PC consomme trop de RAM pour une raison structurelle, pas à cause d'un seul bug : la console a **une** mémoire, le PC en a **trois copies** de la même donnée.

1. la mémoire du titre (ses tas XMem, ~4,6 Go privés mesurés) ;
2. nos **fenêtres** de copie de cette mémoire pour le GPU (~3,2–4,0 Go mesurés sur la machine du rapport #4) ;
3. le **staging / pool d'upload** et les caches (listes de commandes, descripteurs, librairie de pipelines), plus la **mémoire GPU « partagée » WDDM** qui retombe en RAM (~4,6–5,5 Go mesurés).

Le plan attaque ces trois postes dans cet ordre :

| Étape | Nature | Effort | Gain RAM attendu | Où on atterrit |
|---|---|---|---|---|
| **S0** | Instrumenter + budget global | 3 j | 0 (mais rend tout le reste mesurable) | baseline fiable |
| **S1** | Profil `10gb` piloté par variables d'environnement | 1–2 j | **−2,5 à −4 Go** | ~11–12,5 Go |
| **S2** | Plafonds + évictions dans le code | 2–3 sem. | **−1,5 à −2,5 Go** | ~9,5–11 Go |
| **S3** | Architecture mémoire (copies en VRAM, copy-on-touch, descripteurs traduits une fois) | 4–6 sem. | **−1,5 à −2,5 Go** | **~8,5–9,5 Go** |
| **S4** | Validation : soak 60 min, A/B, non-régression | 1 sem. | — | release v6 |

**Porte de décision :** si après S2 le régime stable est encore > 11 Go, S3 n'est pas optionnel : c'est la seule voie qui tient la promesse « < 10 Go » de façon durable (c'est exactement le chemin que décrit Kelvaroq : 15,5 Go de pointe → 7–10,5 Go en session, voir §3.2).

**Ce qui est sûr :** S0 et le bloc S1 (hors R1.9) sont sans risque fonctionnel — S0 n'ajoute que des compteurs, S1 n'utilise que des variables déjà lues par le code.
**Ce qui est expérimental :** S2.3 (listes), S2.5 (arènes), S2.9 (WDDM), et tout S3.

---

## 1. Définitions : de quelle « RAM » parle-t-on ?

Trois chiffres différents sont souvent appelés « RAM ». Il faut les suivre séparément, sinon on optimise le mauvais.

| Métrique | Où la lire | Ce qu'elle contient | Ce qu'on vise |
|---|---|---|---|
| **Working set privé** | Gestionnaire des tâches → Détails → « Mémoire (ensemble de travail privé) » ; F3 dans le jeu | pages privées réellement en RAM physique | **≤ 9,5 Go** stable |
| **Commit privé** (`PagefileUsage`) | journal VIctory, `copystat::process_memory()` | mémoire privée engagée, RAM **+** fichier d'échange | ≤ 12 Go stable, ≤ 14 Go en pointe |
| **WDDM « Shared GPU memory »** | F3 / `VICTORY_VRAM_STATS=1` (`shared_mb`) | allocations GPU qui débordent en RAM système | **≤ 2,5 Go** (contre 4,6–5,5 mesurés) |

La ligne de log existante à surveiller (toutes les 15 s avec `VICTORY_VRAM_STATS=1`) :

```
vram breakdown (VICTORY_VRAM_STATS=1) vram_mb=… budget_mb=… shared_mb=… shared_budget_mb=…
shadow_live_mb=… filled_tex_mb=… targets_mb=… pool_tex_mb=… pool_free_mb=… pool_stage_mb=…
card_buf_mb=… card_before_mb=… scratch_mb=…
```

et, en build `diagnostics` + `VICTORY_MEMORY_MAP=1`, la carte mémoire par type (`copystat.rs:571`) :

```
memory map (… regions, … ms): the title's heaps (private, console addresses) … MB;
process heap segments (private, 15.8 MB each) … MB; windows of title memory and other 4 MiB allocations … MB;
… ; the title's page pool (mapped, 1 GB and more) … MB; …
```

> ⚠️ Ne pas comparer un « commit » relevé dans le Gestionnaire des tâches avec un `shared_mb` du journal : ce sont deux compteurs différents. Le protocole du §6 impose une seule source par métrique.

---

## 2. État des lieux : où part la RAM aujourd'hui

### 2.1 Sur la machine du rapport #4 (le cas le plus proche de la cible)

Machine : i7-6850K, **16 Go DDR4**, RTX 2070 SUPER 8 Go, pagefile 33 Go sur SSD, `Play-4GB-VRAM.cmd`, 7,8–8,9 FPS.

| Mesure (issue #4) | Valeur |
|---|---|
| VRAM utilisée / budget | 6 309–6 370 Mo / 7 221 Mo |
| **WDDM Shared** | **4 568–5 490 Mo** / 7 450 Mo |
| **`shadow_live_mb`** (fenêtres de mémoire titre) | **3 241–3 976 Mo** |
| Échecs d'allocation | 61 846 upload + 5 961 shared + 75 read-back sur 15 min 43 |

Autrement dit, à eux seuls : ~3,6 Go de fenêtres + ~5 Go de mémoire GPU partagée = **~8,6 Go de RAM avant même de compter les tas du titre**. On est déjà au-delà de 10 Go avant le runtime.

### 2.2 Ce que disent nos propres mesures internes

| Source | Chiffre |
|---|---|
| `docs/findings.md` (RX 7900 XTX, profil Series X) | **40–46 Go privés** : allocateurs des listes **9 Go**, fenêtres **7 Go**, uploads **4 Go** |
| `copystat.rs` (run 30, 18 Go privés) | 4,6 Go tas du titre · 2,6 Go tas de processus (162 segments) · **2,7 Go en 707 allocations de 4 Mo (fenêtres)** · 0,46 Go librairie de pipelines ; **6,2 Go de page pool mappé** (non privé) + 2,0 Go de cache shader du pilote (mappé) |
| `bug-journal.md` (15:42) | **4 241 Mo de staging de textures vivant** ; commit du processus 27,15 / 26,12 Go ; une autre session à **34,42 Go** |
| `host.rs:902` (run 69) | **0,68 Mo privés par liste hôte** → **431 Mo pour 632 listes**, dont beaucoup ne servent jamais |
| `host.rs:885` (run 60) | **42 607 buffers d'upload, 77,9 Go fabriqués en 5 minutes** (recyclés, mais le pic vivant compte) |
| `shadow.rs:5256` (run 60) | **803 fenêtres = 3,3 Go**, alors que ce qui a été demandé dedans ne fait que **1,6 Go** |
| `shadow.rs:5297` (run 65) | 513 des 782 fenêtres demandées sans longueur (**2 052 Mo**) ; sur **3 236 Mo** de fenêtres, **1 988 Mo** seulement ont été copiés |
| `pipeline/library.rs:370` (run 65) | **1 490 Mo de librairie en RAM à 1 minute**, encore **1 300 Mo à la fin** |
| `descriptor.rs` (`Shape`) | jusqu'à ~3,3 Go de shapes avant `VICTORY_PLACED_NORMAL` (v5.1) |

**Conclusion :** le problème n'est pas un fuite unique mais **sept budgets implicites non plafonnés** (§2.3), plus un huitième poste (WDDM shared) qui n'est piloté par rien.

### 2.3 Les sept postes et leur plafond implicite

| # | Poste | Code | Plafond actuel | Comportement quand ça déborde |
|---|---|---|---|---|
| 1 | **Fenêtres de mémoire titre** | `shadow.rs:5256` `WINDOW`, `shadow.rs:2947` `let_go_idle`, `shadow.rs:5627` `exact` | aucun : grille 4 Mo, ou 512 Ko (`VICTORY_WINDOW_KB`), idle 2–10 s | LRU seulement sur copies non référencées ; peut rester à 3–4 Go |
| 2 | **Staging / pool d'upload** | `pool.rs:30` `BLOCK=64 Mo`, `pool.rs:51`, `pool.rs:74`, `pool.rs:116` | blocs 64 Mo, 8 spares, 12 blocs « mûrs » d'avance | jusqu'à 4,2 Go vivants |
| 3 | **Listes hôtes / allocateurs** | `host.rs:555` `bury_lag`, `host.rs:902` `LISTS`, `list.rs` | ~0,68 Mo/liste, préambule paresseux systématique | 431 Mo de base + croissance avec les listes en vol |
| 4 | **Descripteurs placés** | `descriptor.rs:853` `shapes`, `descriptor.rs:893` `Shape = (bool,[u32;14],[u32;14])`, index `BTreeMap` | dédup depuis v5.1, pas de plafond | croissance multi-Go si la normalisation est contournée |
| 5 | **Arènes mémoire par adresse** | `memory.rs:84` `ARENA=64 Mo`, `memory.rs:88` `MOST=49 152 pages (3 Go)` | 3 Go de pages + arènes 64 Mo | jusqu'à 3 Go + slack |
| 6 | **Snapshots / copies exactes** | `shadow.rs:1327` `snapshot_budget`, `shadow.rs:5583` `trim_exact_idle` | 256 Mo sur hôte limité, 512 Mo sinon | 2 pools distincts qui s'additionnent |
| 7 | **Librairie de pipelines** | `pipeline/library.rs:370` `trim` | trim **une seule fois** (`TRIMMED.swap`) | 1,3–1,5 Go résidents |
| 8 | **WDDM shared** | `residency.rs:118` `refresh`, `host.rs` `video_memory` | seuils 80 %/88 % **relatifs au budget**, aucun plafond absolu | 4,6–5,5 Go en RAM |

### 2.4 Pourquoi ça gonfle avec le temps

1. **Les timers d'inactivité sont trop longs sur un hôte 16 Go.** `ram_idle_for()` (`host.rs:382`) donne 10 s au mieux, 5 min seulement si `keep_freed` **et** ≥ 12 Go libres — ce qui n'arrive jamais sur 16 Go. `VICTORY_WINDOW_IDLE_MS=2000` est donc la seule borne réelle.
2. **Les fenêtres sont plus grandes que ce qu'on lit.** La grille par défaut est 4 Mo ; à 512 Ko on a encore 3,2–4,0 Go car beaucoup de fenêtres sont référencées par des slots et ne peuvent pas partir.
3. **Le pool garde des blocs « au cas où ».** `STAGING_KEPT=8` blocs de 64 Mo = 512 Mo garantis, plus les blocs mûrs.
4. **Les listes ne rendent pas leur mémoire de commande tout de suite** (`bury_lag` 8–64) et chacune a un préambule (2ᵉ allocateur + liste) qui peut ne jamais servir.
5. **La librairie n'est rétrécie qu'une fois** : après le premier trim, les rechargements de pipelines regonflent les pages et plus rien ne les libère.
6. **Rien ne plafonne la mémoire GPU partagée** : quand la VRAM est pleine, le pilote puise en RAM sans que le runtime ne dimensionne autre chose que des seuils en pourcentage.

### 2.5 Les trois causes racines

- **C1 — Copies redondantes et surdimensionnées** : fenêtres de 4 Mo/512 Ko pour quelques kilo-octets lus ; copies exactes en double ; snapshots « before » pour chaque plage écrite.
- **C2 — Caches sans budget** : listes, descripteurs, arènes, staging, librairie. Chacun a une politique locale, aucun n'a de plafond global ni de priorité quand la RAM se raréfie.
- **C3 — La donnée du titre vit en RAM, pas en VRAM** : c'est la cause de fond. Tant qu'on garde le modèle « mémoire du titre en RAM + copie pour le GPU », on ne descendra pas durablement sous ~10 Go sur une scène ouverte.

---

## 3. Recherche : ce que font les autres (PortWatch VI)

Source principale : **<https://portwatch-vi.xyz/#race>** (41 efforts suivis, 19 démarrent le jeu, relevé du 29/11/2026), complétée par les README et documents des dépôts.

### 3.1 Tableau de synthèse

| Projet | Approche | Chiffres mémoire publiés | Technique transférable chez nous | Applicable ? |
|---|---|---|---|---|
| **[Kelvaroq](https://github.com/stellarr-studio/kelvaroq)** | Runtime Rust, couche mémoire « directe » | **15,5 Go de pointe**, puis **~10,5 Go jusqu'à 33 min**, puis **~7 Go** (session 36 min, 32 Go DDR5, RTX 4090) | Pages déplacées **seulement si le CPU les touche** ; copies/frame 100 Mo → **< 8 Mo** ; descripteurs traduits **une fois à l'écriture du jeu** (18 s → 60 ms, cible 5 ms) ; **une** command list par liste de jeu (mémoire de commandes du pilote : Go → Mo) ; bookkeeping mémoire **×3000** plus léger ; profils auto par paliers RAM/VRAM | **Oui — cœur de S3** |
| **[VIctory-NVIDIA](https://github.com/trustno1-coder/VIctory-NVIDIA)** | Fork NVIDIA (DLSS/FG, menu F1) | « memory compares moved to the card » : 11 → 22 FPS ; requiert 32 Go | Comparaisons de pages **sur la carte** (moins de buffers miroirs en RAM) ; panneau F3 RAM/VRAM ; gestion mémoire de la frame generation | Oui (partiel) |
| **[DexNom/VIctory](https://github.com/DexNom/VIctory)** | Fork AMD, RT | Réduire le **copy-back** ; mesurer VRAM locale et shared séparément ; chasser ressources dupliquées et staging surdimensionné | Suivi fin des pages réellement écrites par le GPU → plages de retour plus étroites ; **plafond de staging** ; garder un mip résident jusqu'à l'upload du remplaçant | Oui |
| **[sureVI](https://github.com/PL-VIP/sureVI)** | Fork « laptop 6 Go / 16 Go », launcher mémoire | **34–36 Go de commit** au chargement de scène sur 16 Go ; **30 716 Mo** de commit max échantillonné sur 32 Go ; réserve cibles 1 815 Mo ; file de textures bloquée | Launcher qui **vérifie/agrandit le pagefile**, **réserve d'urgence** avant chargement, échantillonnage du commit toutes les 2 s | Oui (S0/S1) |
| **[SlaktarnVI](https://github.com/Slaktarn700/SlaktarnVI)** | Fork Linux/Proton | **~22 Go utilisés** pendant la session sur 32 Go | Beaucoup de travail CPU/frame en moins ; caches hors du dossier source | Partiel |
| **[RAZDA4A-XEN](https://github.com/crossducking/RAZDA4A-XEN)** | Fork 16 Go RAM / RDNA | « **WDDM upload pool leak** éliminé : −95,8 % de temps d'allocation noyau » ; planchers de pool chauds sur 16 Go ; scatter de pages **−84 % d'appels de remap** | `MEM_RESET` sur pages libérées, `VICTORY_SEND_SPARE_MB`, éviction des fenêtres inactives, balayage/enterrement asynchrones (déjà portés) ; **plafond de pool chaud par palier de RAM** | Déjà en partie porté → à durcir |
| **[Dathinel/victory-4gb](https://github.com/Dathinel/victory-4gb)** | Fork 4 Go VRAM | **15,6 Go sur 24 Go** tenus par le jeu | Listes de hash à sauter (déjà intégrées) ; **« les fenêtres de mémoire sur la carte ne donnent rien sur 4 Go »** → ne pas y aller | Non (contre-exemple utile) |
| **[myokex/victory-amd](https://github.com/myokex/victory-amd)** | Fork AMD | Comparaisons AVX2 ; garde sur **chaque vue** d'une page | Moins de write-watch ⇒ moins de buffers de suivi | Oui (S2) |
| **[xcl-dev/xcl](https://github.com/xcl-dev/xcl)** | Couche indépendante tout Xbox | Watchdog GPU ; BCPack non décodé | Vue indépendante des mêmes goulots (copies CPU↔GPU) | Non (référence) |
| **[Marvisak/VIctory](https://github.com/Marvisak/VIctory)** / [uiliannn](https://github.com/uiliannn/VItoriaBr) / [fxceless](https://github.com/fxceless/victory-fork) | Amont / forks de rendu | ~1–4 FPS, pas de chiffre RAM stable | Base de code et correctifs de rendu, pas de stratégie mémoire | Amont |

### 3.2 Fiches courtes

**Kelvaroq — la référence pour la RAM.** Leur constat est le nôtre : « environ deux tiers de la frame partent à garder deux copies de mémoire synchronisées ; la Xbox a une mémoire, un PC en a deux ». Deux résultats comptent pour nous :

- leur couche mémoire « directe » fait vivre la mémoire du jeu **en VRAM derrière les tables de pages du GPU**, alias compris, et ne déplace que les pages que le CPU touche réellement ;
- ils traduisent **chaque descripteur une seule fois, quand le jeu l'écrit**, au lieu de le recalculer chaque frame : travail par frame lourde 18 s → 60 ms, cible 5 ms, et **~3000× moins de bookkeeping**.

Ce sont exactement C1 et C2 de notre analyse. Leur tableau de réglages automatiques par palier (RAM ≥ 16 Go : `VICTORY_TEXTURE_STAGE_MB=128`, `VICTORY_CARD_BUFFERS_MB=512`, `VICTORY_QUEUE2_LANDING_MB=64`) est directement comparable à nos valeurs `Play-4GB-VRAM.cmd` — utile comme point d'étalonnage.

**VIctory-NVIDIA — les comparaisons sur la carte.** Ils ont déplacé le diff des pages **sur le GPU** : 11 → 22 FPS sur leur machine. Effet RAM secondaire mais réel : moins de buffers miroirs côté CPU, et le panneau F3 expose RAM et VRAM en continu. Leur `normal_placed` (padding ABI remis à zéro avant déduplication) est déjà chez nous et a supprimé la croissance de ~3,3 Go des shapes.

**DexNom — la rigueur de mesure.** Leur README de priorités dit presque notre §2 : « réduire le copy-back en suivant les pages que le GPU écrit réellement », « mesurer VRAM locale et mémoire partagée séparément », « chercher les ressources résidentes dupliquées, le staging surdimensionné, les uploads de mips répétés », « garder un mip résident jusqu'à ce que son remplaçant soit monté ». C'est la spécification de S2.3/S2.4.

**sureVI — le réalisme du commit.** Leur doc `docs/windows-memory.md` documente un cas 16 Go où le jeu demande **34–36 Go de commit** au chargement, et un cas 32 Go sans pagefile qui meurt à **32 647 Mo** de commit alors qu'il restait 7,6 Go de RAM physique. Deux enseignements : (a) la métrique qui tue n'est pas le working set mais le **commit** ; (b) une **réserve d'urgence** réservée avant le chargement de scène évite la mort en plein streaming. Leur launcher échantillonne le commit toutes les 2 s — à reprendre tel quel dans S0.

**RAZDA4A-XEN — le pool WDDM.** Ils annoncent l'élimination d'une fuite du pool d'upload WDDM (−95,8 % de temps d'allocation noyau médian) et des « planchers de pool chauds » sur 16 Go. Chez nous, l'équivalent existe (`VICTORY_SEND_SPARE_MB`, spares de staging, `pool.rs:74`), mais **sans plafond global** : c'est le trou que S2.2/S2.9 bouche.

**Dathinel/victory-4gb — le contre-exemple.** Sur une carte 4 Go, ils mesurent que « des fenêtres de mémoire sur la carte ne donnent rien » et que 15,6 Go sur 24 Go restent tenus par le jeu. Autrement dit : sur 4 Go de VRAM, la copie doit rester en RAM ; c'est bien la VRAM **CPU-visible (ReBAR/UPLOAD)** qui nous intéresse en S3, pas la VRAM dédiée.

**myokex/xcl** confirment deux points : la garde par vue réduit le suivi d'écritures, et le watchdog/pipeline restent les autres murs — donc toute économie RAM qui coûte des stalls de copie se paiera en FPS : d'où les critères de non-régression du §6.

### 3.3 Ce qu'on ne copie pas

- Pas de code de Kelvaroq tel quel : leur moteur natif n'est pas notre architecture, et leur couche mémoire est encore en test. On reprend **les idées et les mesures**, pas les fichiers.
- Pas de stratégie « fenêtres en VRAM dédiée » sur 4 Go (mesuré sans gain par Dathinel).
- Pas de `Series S + textures 256` comme solution RAM : mesuré comme sans gain suffisant en amont, et ça détruit l'image.
- Tout portage de code doit rester **GPL-3.0-or-later** avec attribution dans `README.md` (section Credits) — c'est la règle du dépôt.

---

## 4. Budget cible

Hypothèse : processus mesuré seul, Windows et navigateur exclus, scène « rue / camp » après 10 min, 1080p UI + rendu 0,5.

| Poste | Aujourd'hui (mesuré/estim.) | Cible S2 | Cible S3 | Levier |
|---|---:|---:|---:|---|
| Tas du titre (XMem privés) | 4,0–4,6 Go | 3,8 Go | 3,4 Go | R3.4 (page pool jetable), sinon rien |
| Fenêtres de mémoire titre | **3,2–4,0 Go** | **1,4 Go** | **0,9 Go** | R1.1–R1.3, R2.1, R3.5 |
| Staging / pool d'upload | 1,5–3,0 Go | **0,9 Go** | 0,8 Go | R1.4–R1.6, R2.2 |
| Listes + descripteurs + arènes | 1,0–2,0 Go | **0,8 Go** | **0,5 Go** | R2.3–R2.6, R3.3 |
| Librairie de pipelines + caches | 0,5–1,5 Go | **0,3 Go** | 0,25 Go | R1.7, R2.7 |
| Audio / IO / divers | ~0,3 Go | 0,3 Go | 0,3 Go | — |
| **WDDM shared (GPU en RAM)** | **4,6–5,5 Go** | **2,5 Go** | **2,0 Go** | R1.8, R2.9 |
| **Total** | **~15–20 Go** | **~10,0–10,1 Go** | **~8,2–8,4 Go** | |

Marge de sécurité visée : **≥ 1,5 Go** de RAM libre sur 16 Go pendant le jeu, pour éviter les `E_OUTOFMEMORY` en cascade du rapport #4.

> Les cibles S2 sont volontairement « à la limite » : c'est la porte de décision. Si S2 ne descend pas sous 10,5 Go, on ne bricole pas des variables supplémentaires : on passe à S3.

---

## 5. Plan d'exécution

### S0 — Mesurer et budgéter (3 jours)

| ID | Tâche | Détail | Livrable |
|---|---|---|---|
| **R0.1** | Harnais de mesure | Script PowerShell `scripts/ram-bench.ps1` : lance `victory.exe run … --console series-s --execute`, échantillonne toutes les 2 s `WorkingSetSize`, `PagefileUsage` (via `Get-Process`), `shared_mb` depuis le log, FPS depuis le panneau ; écrit un CSV | CSV + résumé médian/pointe |
| **R0.2** | Scénario reproductible | 3 scènes : (a) salle du prologue, (b) première mission, (c) rue à > 5 000 draws. Même sauvegarde, même caméra, 10 min | 3 CSV par run |
| **R0.3** | Compteur par poste | Nouveau module `crates/victory-gpu/src/budget.rs` : `Kind` (`Windows`, `Staging`, `Lists`, `Descriptors`, `Arenas`, `Snapshots`, `Library`, `Shared`), `charge()/release()`, `report()`. Brancher sur `shadow.rs` (fenêtres + exact + snapshots), `pool.rs` (staging), `host.rs` (listes + scratch), `descriptor.rs` (shapes), `memory.rs` (arènes), `pipeline/library.rs` | ligne de log `ram ledger (VICTORY_RAM_BUDGET_MB)` |
| **R0.4** | Budget global | `VICTORY_RAM_BUDGET_MB` (défaut : min(60 % de la RAM physique, 10 Go) ; plancher 4 Go). API `under_budget()` utilisée par tous les timers d'inactivité à la place de `available_physical_ram()` | un seul robinet |
| **R0.5** | Panneau | Ajouter au F3 une ligne par poste (8 valeurs) + « over budget » en rouge | capture d'écran |
| **R0.6** | Réserve d'urgence | Repris de sureVI : réserver N Mo (`VICTORY_EMERGENCY_RESERVE_MB=512`) au démarrage et ne les rendre qu'au chargement de scène suivant | évite la mort en streaming |

**Critère de sortie S0 :** on sait dire, à ±300 Mo, combien chaque poste consomme sur les 3 scènes.

### S1 — Profil `10gb` (1–2 jours, sans recompilation)

Le profil est disponible **dès maintenant** sous deux formes : `Play-10GB-RAM.cmd` (wrapper autonome) et le bloc `10gb` ajouté à `Play-4GB-VRAM.cmd` (`.\Play-4GB-VRAM.cmd 10gb`). Les valeurs ci-dessous sont celles des deux fichiers :

```bat
if /i "%~1"=="10gb" (
  echo [VIctory LITE] 10 GB RAM profile active (experimental).
  if not defined VICTORY_WINDOW_KB          set "VICTORY_WINDOW_KB=256"
  if not defined VICTORY_WINDOW_TAILS       set "VICTORY_WINDOW_TAILS=1"
  if not defined VICTORY_WINDOW_IDLE_MS     set "VICTORY_WINDOW_IDLE_MS=1500"
  if not defined VICTORY_KEEP_FREED         set "VICTORY_KEEP_FREED=0"
  if not defined VICTORY_STAGING_SPARES     set "VICTORY_STAGING_SPARES=1"
  if not defined VICTORY_POOL_IDLE_BLOCKS   set "VICTORY_POOL_IDLE_BLOCKS=2"
  if not defined VICTORY_RIPE_BLOCKS        set "VICTORY_RIPE_BLOCKS=0"
  if not defined VICTORY_TEXTURE_STAGE_MB   set "VICTORY_TEXTURE_STAGE_MB=96"
  if not defined VICTORY_SNAPSHOT_POOL_MB   set "VICTORY_SNAPSHOT_POOL_MB=64"
  if not defined VICTORY_SCRATCH_SPARE_MB   set "VICTORY_SCRATCH_SPARE_MB=16"
  if not defined VICTORY_SEND_SPARE_MB      set "VICTORY_SEND_SPARE_MB=16"
  if not defined VICTORY_LIBRARY_IDLE_MS    set "VICTORY_LIBRARY_IDLE_MS=5000"
  if not defined VICTORY_POOL_BLOCK_MB      set "VICTORY_POOL_BLOCK_MB=8"
  if not defined VICTORY_EXACT_TRIM         set "VICTORY_EXACT_TRIM=1"
)
```

Puis tester, **une variable à la fois**, dans cet ordre de gain attendu :

| ID | Variable(s) | Effet attendu | Gain *(estim.)* | Risque |
|---|---|---|---|---|
| **R1.1** | `WINDOW_KB=512→256`, `WINDOW_TAILS=1` | fenêtres plus près de ce qui est lu ; les queues commencent sur 256 Ko | **−0,8 à −1,3 Go** | plus de buffers (surcoût CPU), fragmentation |
| **R1.2** | `WINDOW_IDLE_MS=1500`, `KEEP_FREED=0` | éviction plus tôt des fenêtres non référencées | **−0,3 à −0,6 Go** | recopies si la scène revient (pop-in) |
| **R1.3** | `WINDOW_KB=128` (si R1.1 gagne) | grille encore plus fine | −0,2 à −0,4 Go | ~2× plus d'objets D3D12 ; à mesurer |
| **R1.4** | `TEXTURE_STAGE_MB=96`, `STAGING_SPARES=1` | staging par frame réduit, moins de blocs gardés | **−0,4 à −0,8 Go** | textures en retard (pop-in) |
| **R1.5** | `RIPE_BLOCKS=0`, `POOL_IDLE_BLOCKS=2` (2 = minimum imposé par `pool.rs`) | pas de blocs « mûrs » d'avance, pas de blocs vides gardés | **−0,3 à −0,6 Go** | possibles à-coups au streaming |
| **R1.6** | `POOL_BLOCK_MB=8` | blocs de 8 Mo au lieu de 64 : moins de trous | −0,1 à −0,2 Go | plus d'allocations |
| **R1.7** | `LIBRARY_IDLE_MS=5000` | pages de la librairie rendues plus tôt | **−0,4 à −1,0 Go** | rechargements de pipelines (stutter) |
| **R1.8** | `SNAPSHOT_POOL_MB=64`, `SCRATCH_SPARE_MB=16`, `SEND_SPARE_MB=16` | pools idle réduits | −0,15 à −0,3 Go | aucun identifié |
| **R1.9** | `LEVELS_ON_DEMAND=1` | copies hôtes de textures **niveau par niveau** | inconnu, **à mesurer** | nécessite tiled tier ≥ 2 ; régression visuelle possible |

**Total S1 réaliste : −2,5 à −4 Go.** C'est le « ce soir » du plan : ces variables sont déjà lues par le code, aucune recompilation, aucun risque de corruption — seulement des compromis pop-in/stutter.

**Ce que S1 ne peut pas faire :** descendre les fenêtres référencées, les listes en vol, les descripteurs, ni la mémoire GPU partagée. D'où S2.

### S2 — Plafonds et évictions (2–3 semaines)

#### R2.1 — Budget global des fenêtres (le plus gros gain)

Aujourd'hui : 803 fenêtres = 3,3 Go pour 1,6 Go utiles (`shadow.rs:5256`). Objectif : **plafond dur** et éviction LRU étendue.

```rust
// shadow.rs — nouveau
fn window_budget() -> u64 {
    static BYTES: OnceLock<u64> = OnceLock::new();
    *BYTES.get_or_init(|| {
        std::env::var("VICTORY_WINDOW_BUDGET_MB").ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .map(|mb| mb << 20)
            .unwrap_or_else(|| budget::default_share(budget::Kind::Windows)) // ~1,2–1,6 Go
    })
}

// avant de fabriquer une fenêtre :
if WINDOW_MAPPED_BYTES.load(Relaxed) + len > window_budget() {
    let freed = evict_windows(len, /*allow_recent=*/ false); // strong_count == 1 && references == 1
    if freed < len {
        WINDOW_OVER_BUDGET.fetch_add(len - freed, Relaxed);   // visible au F3
        // ne jamais dropper la correction : on crée quand même, mais on le dit
    }
}
```

- Éviction : LRU sur `used`, puis « plus grande fenêtre non référencée ».
- Compteur `WINDOW_OVER_BUDGET` exposé au panneau et au log.
- Garde-fou : ne jamais évincer une fenêtre référencée par un slot ou une liste en vol (`references(&buffer) == 1` est déjà le test).
- **Gain attendu : −1,5 à −2,0 Go** (de 3,2–4,0 à 1,2–1,6). **Risque :** pop-in sur les scènes qui reviennent ; à coupler avec `VICTORY_WINDOW_TAILS`.

#### R2.2 — Budget global du staging

`pool.rs` : ajouter un `most_bytes` au pool `STAGING` (le code a déjà `pool.most` pour le nombre de blocs).

- `VICTORY_STAGING_BUDGET_MB` (défaut 768 Mo sur ≤ 16 Go, 1,5 Go sinon).
- Quand le budget est atteint : libérer **tout bloc vide** immédiatement (pas attendre `REST=2500 ms`), puis réduire la taille des blocs neufs à 8 Mo.
- Interdire la croissance d'un bloc si `residency::pressured()`.
- **Gain : −0,4 à −0,8 Go.** **Risque :** uploads reportés (file plus longue).

#### R2.3 — Listes hôtes : préambule paresseux et plafond

`host.rs:902` documente 0,68 Mo par liste et 631 listes vivantes en run 65.

1. `VICTORY_NO_PRELUDE=1` : ne pas créer le 2ᵉ allocateur + liste tant qu'il n'est pas réellement demandé (ou le détruire après N frames sans usage).
2. `VICTORY_LISTS_MAX` (défaut 96 sur ≤ 16 Go) : au-delà, réutiliser la plus ancienne liste **dont la fence est passée** au lieu d'en créer une ; journaliser les refus.
3. `bury_lag` par défaut **4** (au lieu de 16) sur hôte limité, et `0` possible par variable.

**Gain : −0,2 à −0,4 Go**, plus une réduction de la fragmentation du tas de processus (2,6 Go en 162 segments, run 30).
**Risque :** device loss si une liste est réutilisée trop tôt ⇒ la condition « fence passée » est non négociable.

#### R2.4 — Descripteurs : clé compacte + plafond

`descriptor.rs:893` : `Shape = (bool, [u32;14], [u32;14])` ≈ 116 octets, indexé dans un `BTreeMap` (nœuds ~50–200 octets/clé, estim.). Même dédupliqué, un monde ouvert peut produire des centaines de milliers de formes.

- Remplacer l'index par `HashMap<u64, u32>` où la clé est un hash 64 bits (blake3 déjà en dépendance) de la forme normalisée ; garder `shapes: Vec<Shape>` pour le payload.
- Plafond `VICTORY_PLACED_CACHE_MB` (défaut 256 Mo) : au-delà, évincer les formes non référencées par un slot vivant ; un miss re-insère (la dédup reste correcte).
- Trim par `HostHeap` quand aucun slot ni liste ne le référence depuis N frames.

**Gain : −0,3 à −0,8 Go.** **Risque :** collisions de hash ⇒ résolution par comparaison complète (obligatoire).

#### R2.5 — Arènes mémoire par adresse

`memory.rs:84` (`ARENA=64 Mo`) et `memory.rs:88` (`MOST=3 Go`).

- `VICTORY_MEMORY_ARENA_MB` (défaut 16 Mo), `VICTORY_MEMORY_PAGES_MB` (défaut 768 Mo sur ≤ 16 Go).
- `SWEEP` 128 → 32 frames pour rendre plus vite les pages d'une structure qui n'existe plus.
- Ne jamais dépasser `MOST` sans évincer d'abord les pages non nommées.

**Gain : −0,1 à −0,3 Go** et surtout un plafond (aujourd'hui 3 Go + arènes).

#### R2.6 — Copies exactes et snapshots

- Un seul budget partagé entre `EXACT` (`shadow.rs:5627`, `MANY=256`, `LATELY=512`) et le pool de snapshots (`shadow.rs:1327`) : `VICTORY_COPY_CACHE_MB` (défaut 128 Mo sur ≤ 16 Go).
- Baisser `MANY` à 96 et `LATELY` à 256 quand `pressured()`.
- **Gain : −0,1 à −0,2 Go.**

#### R2.7 — Librairie : trim répété

`pipeline/library.rs:370` : `TRIMMED.swap(true)` ne permet **qu'un seul** trim. Remplacer par :

```rust
static LAST_TRIM: AtomicU64 = AtomicU64::new(0);
let now = crate::host::now_ms();
if now < LOADED_AT.load(Relaxed) + quiet_ms || now < LAST_TRIM.load(Relaxed) + quiet_ms {
    return;
}
LAST_TRIM.store(now, Relaxed);
// … VirtualUnlock des pages, comme aujourd'hui
```

- Défaut `VICTORY_LIBRARY_IDLE_MS=5000` sur ≤ 16 Go.
- Option `VICTORY_LIBRARY_TRIM=aggressive` : trim aussi après chaque rafale de créations (`LOADED_AT`).
- **Gain : −0,5 à −1,0 Go** (1 300–1 490 Mo résidents mesurés). **Risque :** stutter au prochain chargement de pipeline.

#### R2.8 — Scratch et send spares

Déjà réglables (`VICTORY_SCRATCH_SPARE_MB`, `VICTORY_SEND_SPARE_MB`) ; ajouter un plancher sous pression (0 spare quand `critical_commit()`), et un compteur au ledger.

#### R2.9 — Plafond WDDM shared

Aujourd'hui `residency::refresh()` ne regarde que des **pourcentages** du budget. Ajouter :

- `VICTORY_SHARED_BUDGET_MB` (défaut : 2,5 Go sur ≤ 8 Go de VRAM, 4 Go sinon).
- Quand `shared_used > budget` : (a) passer en `D3D12_RESIDENCY_PRIORITY_LOW` les textures spéculatives et les copies de buffers non lues cette frame ; (b) `ID3D12Device::Evict` sur les ressources non référencées ; (c) refuser les prefetch (`prefetch_limit` → 16 Mo) jusqu'à repasser sous 90 %.
- Vérifier au passage que `VICTORY_CARD_BUFFERS_MB=512` reste gagnant en FPS : c'est 512 Mo qui peuvent être locaux **ou** partagés.
- **Gain : −1,5 à −2,5 Go** de RAM. **Risque :** plus de re-uploads de textures (FPS), et `Evict` mal placé = device loss ⇒ ne jamais évincer une ressource nommée par une liste en vol.

#### R2.10 — Tests

Chaque R2.x arrive avec : test unitaire (plafond respecté, éviction ne touche pas les référencées), ligne de log, et une entrée dans `docs/bug-journal.md` avec la mesure avant/après.

### S3 — Architecture mémoire (4–6 semaines)

> C'est ici que se joue la différence entre « 10,5 Go » et « 9 Go ».

#### R3.1 — Copies de buffers en VRAM CPU-visible (ReBAR / UPLOAD heap)

Les fenêtres vivent aujourd'hui en RAM (~3,6 Go). Une copie **en lecture seule** peut vivre dans le heap UPLOAD (écriture CPU, lecture GPU), donc en VRAM mappée :

- écrire la copie par `memcpy` vers la mémoire write-combined (le refresh existe déjà) ;
- ne rapatrier en RAM que les copies que le CPU doit **relire** (retour d'écritures shader) ;
- condition : `D3D12_FEATURE_D3D12_OPTIONS::GPUUploadHeapSupported` (déjà interrogé par Kelvaroq et par nous pour `card_ready`).

**Gain : −1,0 à −1,5 Go** de fenêtres, au prix de lectures CPU plus lentes (write-combined non caché). **À faire d'abord sur les fenêtres de vertex/index/constantes**, jamais sur celles que `land` relit.

#### R3.2 — Mémoire du titre en VRAM + copy-on-touch

Le vrai saut. Reprendre l'idée de Kelvaroq, pas leur code :

1. allouer les tas GPU du titre (ceux qui passent par `XMemAllocatePhysicalPages`, déjà des **sections pagefile**) comme ressources **sparse** aliasées dans une heap de VRAM ;
2. tenir une table de pages 64 Ko indiquant, pour chaque page, « en VRAM », « en RAM », « les deux » ;
3. faute de page CPU (VEH sur garde `PAGE_NOACCESS`) ⇒ rapatrier la page, laisser le GPU la lire en VRAM ;
4. `XMemFreePhysicalPages` ⇒ dé-aliaser et `MEM_RESET` (déjà fait, `xmem.rs:735`).

**Gain : −1,5 à −2,5 Go** sur les 4,6 Go de tas du titre, et suppression de la plupart des copies si le GPU lit directement la VRAM. **Risque élevé** : gestion des fautes, deadlocks, device loss. À faire derrière `VICTORY_TITLE_MEMORY=direct`, off par défaut, avec un soak de 60 min avant activation.

#### R3.3 — Descripteurs traduits une fois

Aujourd'hui, les tables sont recalculées/mirrorées chaque frame ; Kelvaroq passe de 18 s à 60 ms par frame lourde en traduisant **à l'écriture du jeu** et en gardant l'index. Chez nous : `descriptor/host.rs` + `descriptor.rs`.

- À l'écriture d'un slot (déjà détectée par `watch.rs` / `PAGE_WRITES`), enregistrer la forme finale et l'index de slot ;
- la frame ne fait plus que « publier » l'entrée ;
- supprimer les caches par frame devenus inutiles (source de RAM).

**Gain : −0,2 à −0,5 Go** et surtout moins de CPU (donc plus de marge pour les copies).

#### R3.4 — Page pool jetable

`xmem.rs` crée des sections `SEC_RESERVE` ; les pages libérées sont `MEM_RESET`. Ajouter, sous pression :

- `OfferVirtualMemory` / `ReclaimVirtualMemory` sur les plages non mappées (expérimental) ;
- trim périodique du working set (`SetProcessWorkingSetSizeEx`) **seulement** quand `available_physical_ram() < 1,5 Go`, avec mesure des I/O pagefile ;
- journaliser ce qui est rendu.

**Gain : −0,3 à −0,8 Go** de working set (pas de commit). **Risque :** I/O disque, stutter, et sur SSD SATA le temps de retour peut dépasser la frame.

#### R3.5 — Fenêtres remplacées par un directory de pages

Généraliser `memory.rs` (directory 64 Ko) aux vues racines : au lieu d'une fenêtre de 256 Ko–4 Mo, ne copier que les pages 64 Ko réellement lues, avec un directory que le shader consulte. C'est le même mécanisme que `SLOT_MEMORY`, déjà présent.

**Gain : −0,3 à −0,6 Go** et suppression du surdimensionnement structurel (803 fenêtres / 3,3 Go pour 1,6 Go utiles).

### S4 — Validation (1 semaine)

- Soak **60 min** × 3 sur la machine 16 Go, scènes (a)/(b)/(c).
- A/B contre v5.3 : FPS médian, 1 % low, drops, device loss, `E_OUTOFMEMORY`.
- Comparaison d'images (mêmes frames enregistrées via `VICTORY_CAPTURE`) : aucune régression visuelle tolérée sur géométrie/textures.
- Mise à jour : `README.md` (section mémoire), `docs/findings.md` (chiffres), `docs/bug-journal.md` (journal), `Play-4GB-VRAM.cmd` (profil `10gb` par défaut ? non : opt-in).

---

## 6. Protocole de mesure et critères d'acceptation

### 6.1 Préparation machine

- Pagefile **fixe 24–32 Go sur SSD** (pas « géré par Windows » : il rétrécit, cf. sureVI).
- Pilote GPU à jour, `victory.exe` en « Hautes performances » dans les paramètres graphiques Windows.
- Navigateur/launchers fermés ; `FreeRam`-like : mesurer après 2 min d'inactivité.

### 6.2 Commandes

```powershell
# build mesuré
cargo build --release -p victory

# run type, une scène
$env:VICTORY_GAME_DIR = 'D:\Games\MyDump'
$env:VICTORY_VRAM_STATS = '1'
$env:VICTORY_PANEL = '1'
$env:VICTORY_LOG = 'info'
.\Play-4GB-VRAM.cmd 10gb   # une fois le bloc S1 ajouté au launcher
```

Build `diagnostics` pour la carte mémoire :

```powershell
cargo build --profile diag -p victory --features diagnostics
$env:VICTORY_MEMORY_MAP = '1'
target\diag\victory.exe run "$env:VICTORY_GAME_DIR\game_scarlett_master.exe" --console series-s --execute
```

### 6.3 Ce qu'on relève (toutes les 2 s, CSV)

| Colonne | Source |
|---|---|
| `ws_mb` | `(Get-Process victory).WorkingSet64` |
| `commit_mb` | `(Get-Process victory).PagedMemorySize64` (approx.) ou `PagefileUsage` du log |
| `shared_mb`, `vram_mb` | log `vram breakdown` |
| `shadow_live_mb` | idem |
| `fps`, `frame_ms` | panneau F3 / ligne de frame |
| `drops` | ligne de frame |

### 6.4 Critères go / no-go

| Critère | Seuil |
|---|---|
| Working set privé, régime stable (10–60 min) | **≤ 9,5 Go** |
| Working set privé, pointe au chargement de scène | ≤ 10,5 Go |
| Commit privé max | ≤ 14 Go (avec pagefile 32 Go) |
| `shared_mb` max | ≤ 2,5 Go |
| FPS médian vs v5.3 (même scène) | ≥ **90 %** |
| 1 % low | ≥ 85 % de la v5.3 |
| `E_OUTOFMEMORY` sur 60 min | **0** |
| Device loss / crash sur 60 min | **0** |
| Régression visuelle | aucune (A/B captures) |

### 6.5 Règle d'A/B

- **Une** variable ou **un** commit à la fois.
- 2 runs par configuration, médiane ; on ignore les écarts < 5 % (la scène varie, cf. `findings.md`).
- Chaque résultat va dans `docs/bug-journal.md` avec : commit, machine, scène, valeurs, conclusion.

---

## 7. Risques et parades

| Risque | Probabilité | Impact | Parade |
|---|---|---|---|
| Pop-in accru (fenêtres/staging trop serrés) | haute | moyen | gradients par palier de RAM ; `VICTORY_WINDOW_TAILS` + directory de pages (R3.5) |
| Stutter au rechargement de pipelines | moyenne | moyen | warm shaders avant session (`victory warm --used`), trim seulement inactif > 5 s |
| Device loss par éviction trop agressive | moyenne | **élevé** | ne jamais évincer une ressource référencée ; soak 60 min ; `bury_lag` non nul par défaut |
| I/O pagefile qui sature le SSD | moyenne | élevé | trim working set uniquement sous 1,5 Go libres, mesurer les I/O |
| Copies en VRAM plus lentes (WC non caché) | moyenne | moyen | commencer par vertex/index/constantes ; mesurer frame time, pas seulement RAM |
| S3 instable | haute | élevé | flag off par défaut, build séparé, critères de sortie stricts |
| Règles de licence / attribution | faible | légal | GPL-3.0, crédits dans README, pas de code externe non tracé |

---

## 8. Planning

| Semaine | Contenu | Jalon |
|---|---|---|
| 1 | S0 complet, baseline 3 scènes | `ram-ledger` + CSV de référence |
| 1–2 | S1 profil `10gb`, A/B variable par variable | premier −2,5 à −4 Go, décision go/no-go S2 |
| 2–4 | S2.1 → S2.9 | ≤ 11 Go, tests unitaires, journal |
| 5–9 | S3.1 → S3.5 | ≤ 9,5 Go, soak 60 min |
| 10 | S4 validation + docs + release v6 | release |

**Effort total :** ~8–10 semaines à temps partiel, ou 4–5 semaines à plein temps. S0+S1 sont livrables en 3–4 jours et déjà utiles.

---

## 9. Annexes

### A. Variables d'environnement

**Déjà lues par le code (à utiliser tel quel) :** `VICTORY_WINDOW_KB`, `VICTORY_WINDOW_TAILS`, `VICTORY_WINDOW_IDLE_MS`, `VICTORY_KEEP_FREED`, `VICTORY_BURY_LAG`, `VICTORY_EXACT_TRIM`, `VICTORY_SNAPSHOT_POOL_MB`, `VICTORY_SCRATCH_SPARE_MB`, `VICTORY_SEND_SPARE_MB`, `VICTORY_STAGING_SPARES`, `VICTORY_STAGING_PACK`, `VICTORY_POOL_IDLE_BLOCKS`, `VICTORY_POOL_BLOCK_MB`, `VICTORY_POOL_MAX_KB`, `VICTORY_RIPE_BLOCKS`, `VICTORY_TEXTURE_STAGE_MB`, `VICTORY_TEXTURE_STAGE_MS`, `VICTORY_LIBRARY_IDLE_MS`, `VICTORY_LIBRARY_TRIM`, `VICTORY_LEVELS_ON_DEMAND`, `VICTORY_TILE_IDLE_RELEASE`, `VICTORY_DSTORAGE_RAM_ACCOUNTING`, `VICTORY_UPLOAD_AHEAD`, `VICTORY_DYNAMIC_SLOTS`, `VICTORY_CARD_BUFFERS_MB`, `VICTORY_CARD_BUFFERS_MIN_KB`, `VICTORY_MEMORY_MAP`, `VICTORY_VRAM_STATS`, `VICTORY_PANEL`.

**À créer (ce plan) :** `VICTORY_RAM_BUDGET_MB`, `VICTORY_WINDOW_BUDGET_MB`, `VICTORY_STAGING_BUDGET_MB`, `VICTORY_LISTS_MAX`, `VICTORY_NO_PRELUDE`, `VICTORY_PLACED_CACHE_MB`, `VICTORY_MEMORY_ARENA_MB`, `VICTORY_MEMORY_PAGES_MB`, `VICTORY_COPY_CACHE_MB`, `VICTORY_SHARED_BUDGET_MB`, `VICTORY_EMERGENCY_RESERVE_MB`, `VICTORY_TITLE_MEMORY` (`pagefile` | `direct`).

### B. Squelette `budget.rs`

```rust
//! Un seul robinet pour la RAM du processus (plan RAM ≤ 10 Go).
use std::sync::atomic::{AtomicU64, Ordering};

#[derive(Clone, Copy)]
pub enum Kind { Windows, Staging, Lists, Descriptors, Arenas, Snapshots, Library, Shared }

const KINDS: usize = 8;
static USED: [AtomicU64; KINDS] = [const { AtomicU64::new(0) }; KINDS];
static OVER: [AtomicU64; KINDS] = [const { AtomicU64::new(0) }; KINDS];

pub fn budget_bytes() -> u64 {
    static BYTES: std::sync::OnceLock<u64> = std::sync::OnceLock::new();
    *BYTES.get_or_init(|| {
        let asked = std::env::var("VICTORY_RAM_BUDGET_MB").ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .map(|mb| mb << 20);
        asked.unwrap_or_else(|| (physical_ram() / 10 * 6).min(10 << 30)).max(4 << 30)
    })
}

pub fn charge(kind: Kind, bytes: u64) { USED[kind as usize].fetch_add(bytes, Ordering::Relaxed); }
pub fn release(kind: Kind, bytes: u64) { USED[kind as usize].fetch_sub(bytes, Ordering::Relaxed); }
pub fn over(kind: Kind, bytes: u64) { OVER[kind as usize].fetch_add(bytes, Ordering::Relaxed); }

pub fn report() -> String { /* "windows=… staging=… lists=… … shared=… / budget=…" */ }
```

Branchements : `shadow.rs` (`make`/`drop` de `Shadow`), `pool.rs` (`take`/`give_back`), `host.rs` (`new_list`/reset), `descriptor.rs` (`shape`), `memory.rs` (page prise/rendue), `pipeline/library.rs` (trim), `residency.rs` (shared).

### C. Références

- PortWatch VI — la course : <https://portwatch-vi.xyz/#race> (41 efforts, relevé 29/11/2026).
- Kelvaroq : <https://github.com/stellarr-studio/kelvaroq> — RAM 15,5 Go de pointe → 10,5 → 7 Go ; couche mémoire directe ; descripteurs traduits une fois ; profils par palier.
- VIctory-NVIDIA : <https://github.com/trustno1-coder/VIctory-NVIDIA> — comparaisons mémoire sur la carte (11 → 22 FPS), panneau F3.
- DexNom/VIctory : <https://github.com/DexNom/VIctory> — priorités « réduire le copy-back », « mesurer local vs shared », staging/duplications.
- sureVI : <https://github.com/PL-VIP/sureVI> — commit 34–36 Go sur 16 Go, réserve d'urgence, échantillonnage commit.
- SlaktarnVI : <https://github.com/Slaktarn700/SlaktarnVI> — ~22 Go utilisés sur 32 Go.
- RAZDA4A-XEN : <https://github.com/crossducking/RAZDA4A-XEN> — fuite du pool WDDM, planchers de pool chauds, scatter de pages.
- Dathinel/victory-4gb : <https://github.com/Dathinel/victory-4gb> — 15,6 Go / 24 Go, « fenêtres en VRAM : sans gain sur 4 Go ».
- myokex/victory-amd : <https://github.com/myokex/victory-amd> — garde par vue, comparaisons AVX2.
- xcl-dev/xcl : <https://github.com/xcl-dev/xcl> — watchdog, BCPack.
- fxceless/victory-fork : <https://github.com/fxceless/victory-fork> — base de la famille.
- Nos mesures : `docs/findings.md`, `docs/bug-journal.md`, `crates/victory-gpu/src/copystat.rs` (carte mémoire), issue #4 et #5 de <https://github.com/vix0e0e/VIctory-LITE/issues>.

### D. Modèle d'entrée de journal

```
## 2026-12-__, <tâche R2.1>
Machine : <CPU>, <RAM>, <GPU>, pilote <ver>, pagefile <Go>.
Scène : <a/b/c>, sauvegarde <id>, 10 min, 2 runs.
Avant : ws 12,8 Go / commit 15,9 Go / shared 5,1 Go / shadow_live 3,7 Go / FPS 8,1
Après : ws 10,9 Go / commit 14,2 Go / shared 4,9 Go / shadow_live 1,6 Go / FPS 7,9 (-2,5 %)
Décision : gardé / revert. Détail : <lien log>.
```

---

### Note finale

Ce plan est volontairement ordonné par **rapport gain/risque** : S0 mesure, S1 récupère 3 Go sans coder, S2 pose les plafonds qui manquent, S3 va chercher les 1,5–2,5 Go restants là où ils sont réellement — dans le fait que la mémoire du jeu n'a pas à exister deux fois. Si vous ne devez faire qu'une chose cette semaine : **R0.1 + le profil `10gb`**, puis revenez avec les CSV ; le reste du plan se recalibre sur vos chiffres.
