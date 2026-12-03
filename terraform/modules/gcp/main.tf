# terraform/modules/gcp — attested Safebox on GCE Confidential VM (SEV-SNP).
# refactor.md Phase 2.2. Image from `nix build .#gce`, uploaded to GCS + created
# as a Compute image. SEV-SNP gives encrypted RAM + measured boot via vTPM.

terraform {
  required_providers {
    google = { source = "hashicorp/google", version = "~> 5.0" }
  }
}

variable "project"     { type = string }
variable "region"      { type = string  default = "us-central1" }
variable "zone"        { type = string  default = "us-central1-a" }
variable "image"       { type = string  description = "Safebox NixOS GCE image (from nix build .#gce)" }
variable "machine_type"{ type = string  default = "c3d-standard-4" } # Current AMD SEV-SNP family
variable "data_disk_gb"{ type = number  default = 200 }

provider "google" { project = var.project  region = var.region  zone = var.zone }

resource "google_compute_disk" "data" {
  name = "safebox-data"
  size = var.data_disk_gb
  type = "pd-ssd"
  zone = var.zone
}

resource "google_compute_instance" "safebox" {
  name         = "safebox"
  machine_type = var.machine_type
  zone         = var.zone

  # Confidential VM: encrypted RAM + attestation (SEV-SNP).
  confidential_instance_config {
    enable_confidential_compute = true
    confidential_instance_type  = "SEV_SNP"
  }
  # Measured boot via vTPM + integrity monitoring.
  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }

  boot_disk { initialize_params { image = var.image } }

  attached_disk {
    source      = google_compute_disk.data.id
    device_name = "safebox-data"   # ZFS pool device (separate from boot; F2)
  }

  network_interface {
    network    = google_compute_network.safebox.id
    subnetwork = google_compute_subnetwork.safebox.id
    access_config {}
  }

  # No SSH keys added — Bug-5 zero-shell invariant.
  tags = ["safebox"]
}

# Dedicated VPC — no default network rules.
resource "google_compute_network" "safebox" {
  name                    = "safebox-net"
  auto_create_subnetworks = false
}

resource "google_compute_subnetwork" "safebox" {
  name          = "safebox-subnet"
  ip_cidr_range = "10.0.0.0/24"
  region        = var.region
  network       = google_compute_network.safebox.id
}

# Firewall: HTTPS + attestation challenge only. No SSH.
resource "google_compute_firewall" "safebox_ingress" {
  name    = "safebox-allow-https"
  network = google_compute_network.safebox.id

  allow {
    protocol = "tcp"
    ports    = ["443", "8443"]   # HTTPS + attestation challenge
  }

  source_ranges = ["0.0.0.0/0"]
  target_tags   = ["safebox"]
}

resource "google_compute_firewall" "safebox_deny_all" {
  name     = "safebox-deny-all"
  network  = google_compute_network.safebox.id
  priority = 65534

  deny { protocol = "all" }

  source_ranges = ["0.0.0.0/0"]
  target_tags   = ["safebox"]
}

output "instance_name" { value = google_compute_instance.safebox.name }
output "internal_ip"   { value = google_compute_instance.safebox.network_interface[0].network_ip }
