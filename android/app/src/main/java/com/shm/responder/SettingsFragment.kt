package com.shm.responder

import android.content.Intent
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import android.widget.Toast
import androidx.fragment.app.Fragment
import com.google.android.material.button.MaterialButton

class SettingsFragment : Fragment() {

    private lateinit var session: AppSessionManager
    private lateinit var fcmStatusText: TextView

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View {
        return inflater.inflate(R.layout.fragment_settings, container, false)
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        session = AppSessionManager(requireContext())

        view.findViewById<TextView>(R.id.settingsNameText).text =
            session.store.getUserName().ifBlank { "SHM User" }
        view.findViewById<TextView>(R.id.settingsEmailText).text =
            session.store.getUserEmail()
        view.findViewById<TextView>(R.id.settingsWsNameText).text =
            session.store.getWorkspaceName()
        view.findViewById<TextView>(R.id.settingsWsRoleText).text =
            "Role: ${session.store.getWorkspaceRole().uppercase()}"

        fcmStatusText = view.findViewById(R.id.settingsFcmStatusText)
        fcmStatusText.text = session.store.getFcmStatusSummary()

        view.findViewById<MaterialButton>(R.id.settingsSwitchWsBtn).setOnClickListener {
            startActivity(Intent(requireContext(), WorkspacePickerActivity::class.java))
        }

        view.findViewById<MaterialButton>(R.id.settingsReRegisterFcmBtn).setOnClickListener {
            fcmStatusText.text = "Syncing with FCM & AWS SNS..."
            session.ensureFcmRegistered(force = true) { ok, err ->
                if (!isAdded) return@ensureFcmRegistered
                requireActivity().runOnUiThread {
                    if (ok) {
                        fcmStatusText.text = session.store.getFcmStatusSummary()
                        Toast.makeText(requireContext(), R.string.device_registered, Toast.LENGTH_SHORT).show()
                    } else {
                        fcmStatusText.text = "Registration failed: ${err ?: "unknown error"}"
                    }
                }
            }
        }

        view.findViewById<MaterialButton>(R.id.settingsLogoutBtn).setOnClickListener {
            session.signOut()
            val intent = Intent(requireContext(), AuthActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK
            }
            startActivity(intent)
        }
    }
}
