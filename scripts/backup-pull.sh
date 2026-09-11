#!/usr/bin/env bash
# ============================================================
#  LA COPIE HORS SERVEUR — la moitié de l'obligation que le VPS seul
#  ne peut pas tenir.
#
#  Le VPS sauvegarde tous les jours (timer systemd
#  `sauvegarde-alto`, script `/srv/backups/sauvegarde.sh`, versionné
#  ici sous vps-sauvegarde-quotidienne.sh). Ça couvre l'incident
#  TECHNIQUE — mauvaise migration, table effacée, volume supprimé.
#  Ça ne couvre pas l'incident PHYSIQUE : si la machine disparaît, la
#  sauvegarde disparaît avec elle. RGPD art. 32.1.c parle des deux.
#
#  Ce script est la seconde couche. Il rapatrie :
#    · les dumps de base et le contenu éditorial (~110 Ko/jour)
#    · les images produits (1,1 Go, volume uploads) — en rsync, donc
#      seuls les nouveaux fichiers traversent après la première fois.
#
#  POURQUOI PAS UN DÉPÔT GITHUB PRIVÉ (l'intention d'origine, notée
#  dans backup-prod-db.sh) : un dépôt Git conserve TOUT son
#  historique. Une sauvegarde qu'on ne peut plus effacer contredit la
#  limitation de conservation (art. 5.1.e) et le droit à l'effacement
#  (art. 17) — on créerait une infraction pour en réparer une. La
#  bonne cible « qui s'efface toute seule », le jour où ça ne doit plus
#  dépendre de ce Mac, c'est un stockage objet en France (Scaleway,
#  OVH) avec une règle de cycle de vie à 30 jours.
#
#  Usage :  ./scripts/backup-pull.sh
# ============================================================
set -euo pipefail

HOST="${VPS:-debian@57.129.41.126}"
DEST="${BACKUP_DIR:-$HOME/Workspace/Sauvegardes/alto}"

mkdir -p "$DEST/dumps" "$DEST/uploads"

echo "→ dumps et contenu éditorial"
# `sudo cat` côté serveur : /srv/backups est en 700 root (il contient
# des données personnelles, il ne doit pas être lisible par tout compte
# du serveur).
ssh "$HOST" 'sudo tar cf - -C /srv/backups .' | tar xf - -C "$DEST/dumps"

echo "→ images produits (rsync : seules les nouveautés traversent)"
# `--rsync-path="sudo rsync"` : rsync tourne en root SUR LE SERVEUR.
# /var/lib/docker est en 700 root et doit le rester — desserrer les
# droits d'un dossier de données pour pouvoir le sauvegarder, ce serait
# payer la sauvegarde en sécurité.
rsync -az --delete --rsync-path="sudo rsync" \
  "$HOST:/var/lib/docker/volumes/alto-focus_uploads-data/_data/" \
  "$DEST/uploads/"

DERNIER=$(ls -t "$DEST/dumps"/alto-db-*.sql.gz 2>/dev/null | head -1 || true)
if [ -n "$DERNIER" ]; then
  # Une archive corrompue qui porte le bon nom est pire que rien :
  # on vérifie qu'elle se décompresse AVANT de dire que tout va bien.
  gunzip -t "$DERNIER"
  echo "✅ copie à jour — dernier dump : $(basename "$DERNIER") ($(du -h "$DERNIER" | cut -f1), archive valide)"
else
  echo "⚠ aucun dump récupéré — regarder /srv/backups sur le serveur"
  exit 1
fi
echo "   $(du -sh "$DEST" | cut -f1) dans $DEST"
